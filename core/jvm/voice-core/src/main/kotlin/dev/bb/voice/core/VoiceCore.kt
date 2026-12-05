// Headless Voice Mode client core for the JVM and Android. Mirrors core/ts/src/core.ts
// step by step; contract/v1/fixtures pins the shared behaviour.
//
// Threading: the core is confined to one thread. Every API call and every port
// callback must run on that thread (Android: AndroidVoiceCore posts to a
// HandlerThread, never the main thread). Nothing here blocks.
package dev.bb.voice.core

import org.json.JSONObject
import java.net.URLEncoder

enum class Phase(val wire: String) {
    NEEDS_PAIRING("needsPairing"), CHECKING("checking"), AVAILABLE("available"),
    LISTENING("listening"), THINKING("thinking"), SPEAKING("speaking"), ERROR("error"),
}

enum class PeerState(val wire: String) { IDLE("idle"), WORKING("working"), WAITING_APPROVAL("waitingApproval") }

enum class ErrorCode(val wire: String) {
    UNSUPPORTED_PROTOCOL("unsupportedProtocol"), ACCESS_DENIED("accessDenied"), TARGET_UNAVAILABLE("targetUnavailable"), NETWORK("network"),
    SERVER("server"), TRANSPORT_LOST("transportLost"), RESUME_EXPIRED("resumeExpired"),
    MIC_DENIED("micDenied"), AUDIO_FOCUS_LOST("audioFocusLost"), PAIRING_FAILED("pairingFailed");

    companion object {
        @JvmStatic
        /** Contract section 1: a code this core does not know is a server error. */
        fun fromWire(value: String): ErrorCode = values().firstOrNull { it.wire == value } ?: SERVER
    }
}

enum class EndReason(val wire: String) { USER("user"), TRANSFERRED("transferred"), SERVER_ENDED("serverEnded"), ERROR("error") }

data class Snapshot(
    val generation: Int,
    val phase: Phase,
    val reason: String?,
    val retryable: Boolean,
    val target: String?,
    val callId: String?,
    val profile: Profile?,
    val peerState: PeerState,
    val muted: Boolean,
    val protocol: String?,
    val serverVersion: String?,
) {
    /** Same keys and values as the TypeScript snapshot. */
    fun toJson(): JSONObject = JSONObject()
        .put("generation", generation).put("phase", phase.wire).put("reason", reason ?: JSONObject.NULL)
        .put("retryable", retryable).put("target", target ?: JSONObject.NULL).put("callId", callId ?: JSONObject.NULL)
        .put("profile", profile?.let { JSONObject().put("profileId", it.profileId).put("revision", it.revision).put("name", it.name) } ?: JSONObject.NULL)
        .put("peerState", peerState.wire).put("muted", muted).put("protocol", protocol ?: JSONObject.NULL)
        .put("serverVersion", serverVersion ?: JSONObject.NULL)
}

sealed class CoreEvent {
    data class State(val snapshot: Snapshot) : CoreEvent()
    data class Transcript(val role: String, val text: String) : CoreEvent()
    data class Error(val code: ErrorCode, val retryable: Boolean) : CoreEvent()
    data class Ended(val reason: EndReason) : CoreEvent()
    /**
     * A call event the core passes through for the shell: TOOL (with its detail) and any
     * optional event this core does not know (e.g. RESULT_MATERIALS). The core keeps no meaning.
     */
    data class Extension(val type: String, val event: JSONObject) : CoreEvent()
}

fun interface CoreListener {
    fun onEvent(event: CoreEvent)
}

class CoreConfig @JvmOverloads constructor(
    /** https://host of the BB server. */
    @JvmField val baseUrl: String,
    @JvmField val pluginId: String = "voice-mode",
    /** Allow the 0.2.9 path when capabilities is missing (404). */
    @JvmField val allowLegacy: Boolean = false,
    @JvmField val micBacklogMs: Long = Protocol.MIC_BACKLOG_MS,
    /**
     * Start audio with the call instead of at READY, so the person can speak right away; speech before
     * READY is kept (newest earlyMicMs) and sent right after CLIENT_READY. For shells where people
     * talk as soon as they press the button (the car).
     */
    @JvmField val earlyMic: Boolean = false,
    @JvmField val earlyMicMs: Long = Protocol.EARLY_MIC_MS,
    /** Start → READY with audio ready; slow networks (12 s per request) need more than the default. */
    @JvmField val connectDeadlineMs: Long = Protocol.CONNECT_DEADLINE_MS,
)

class CallActiveException : IllegalStateException("callActive") {
    val code: String get() = "callActive"
}

class VoiceCore(private val ports: CorePorts, private val config: CoreConfig) {
    private class Call(val generation: Int, val target: String) {
        var legacy = false
        var socket: CoreSocket? = null
        var token: String? = null
        var lastSeq = 0L
        var attempt = 0
        var retry: Cancellable? = null
        var deadline: Cancellable? = null
        /** Start → READY with audio ready; cleared once the call is up. */
        var connectDeadline: Cancellable? = null
        var connected = false
        var detached = false
        var pendingReady = false
        val backlog = ArrayDeque<Pair<String, Int>>()
        var backlogSamples = 0L
        /** earlyMic: speech before the first READY. */
        val preroll = ArrayDeque<Pair<String, Int>>()
        var prerollSamples = 0L
        var inputHz = 24000
        var ready = false
        var audioStarted = false
        var audioReady = false
        var playing = false
        var routeSwitching = false
        var ended = false
    }

    private val listeners = LinkedHashSet<CoreListener>()
    private var call: Call? = null
    /** Invalidates async results of an older check, pair or start. */
    private var op = 0
    private var snap: Snapshot

    init {
        val unpaired = ports.access.status() == AccessStatus.UNPAIRED
        snap = Snapshot(
            generation = 0, phase = if (unpaired) Phase.NEEDS_PAIRING else Phase.AVAILABLE,
            reason = if (unpaired) "unpaired" else "unchecked", retryable = false, target = null, callId = null,
            profile = null, peerState = PeerState.IDLE, muted = false, protocol = null, serverVersion = null,
        )
    }

    fun snapshot(): Snapshot = snap

    /** Returns a handle that unsubscribes. */
    fun subscribe(listener: CoreListener): Cancellable {
        listeners.add(listener)
        return Cancellable { listeners.remove(listener) }
    }

    // ---- API -------------------------------------------------------------

    fun check(target: String) {
        if (call != null) return
        val current = ++op
        set { it.copy(phase = Phase.CHECKING, reason = "check", retryable = false, target = target) }
        ports.http.getJson(capabilitiesUrl(target), HttpCallback { result ->
            if (current != op || call != null) return@HttpCallback
            when (val outcome = Negotiation.negotiate(result, config.allowLegacy)) {
                is Negotiated.Failed -> failIdle(outcome.code, outcome.retryable)
                is Negotiated.V1 -> set {
                    it.copy(phase = Phase.AVAILABLE, reason = "checked", protocol = "${outcome.major}.${outcome.minor}",
                        serverVersion = outcome.serverVersion, profile = outcome.profile)
                }
                Negotiated.Legacy -> set {
                    it.copy(phase = Phase.AVAILABLE, reason = "checked", protocol = "legacy-0.2", serverVersion = null, profile = null)
                }
            }
        })
    }

    fun pair(code: String) {
        if (call != null) end()
        val current = ++op
        set { it.copy(phase = Phase.CHECKING, reason = "pair", retryable = false) }
        ports.access.pair(code, PairCallback { ok, _ ->
            if (current != op) return@PairCallback
            if (ok) set { it.copy(phase = Phase.AVAILABLE, reason = "paired") }
            else {
                set { it.copy(phase = Phase.NEEDS_PAIRING, reason = "pairingFailed", retryable = true) }
                emit(CoreEvent.Error(ErrorCode.PAIRING_FAILED, true))
            }
        })
    }

    fun unpair() {
        end()
        ++op
        ports.access.unpair()
        set { it.copy(phase = Phase.NEEDS_PAIRING, reason = "unpaired", retryable = false, callId = null, profile = null) }
    }

    /** @throws CallActiveException when a call to another target is active. */
    fun start(target: String) {
        val active = call
        if (active != null) {
            if (active.target == target) return
            throw CallActiveException()
        }
        if (ports.access.status() == AccessStatus.UNPAIRED) {
            set { it.copy(phase = Phase.NEEDS_PAIRING, reason = "unpaired", retryable = false, target = target) }
            return
        }
        val current = ++op
        val created = Call(snap.generation + 1, target)
        call = created
        set {
            it.copy(generation = created.generation, phase = Phase.CHECKING, reason = "connect", retryable = false, target = target,
                callId = null, profile = null, peerState = PeerState.IDLE, protocol = null, serverVersion = null)
        }
        created.connectDeadline = ports.clock.schedule(config.connectDeadlineMs, Runnable {
            created.connectDeadline = null
            if (call === created && !created.ended) fail(ErrorCode.SERVER, true)
        })
        if (config.earlyMic) {
            created.audioStarted = true
            ports.audio.start(Protocol.CONTRACT_HZ, Protocol.CONTRACT_HZ, sink(created))
            if (call !== created) return
        }
        ports.http.getJson(capabilitiesUrl(target), HttpCallback { result ->
            if (current != op || call !== created) return@HttpCallback
            when (val outcome = Negotiation.negotiate(result, config.allowLegacy)) {
                is Negotiated.Failed -> fail(outcome.code, outcome.retryable)
                Negotiated.Legacy -> {
                    if (!target.startsWith("thr_")) return@HttpCallback fail(ErrorCode.UNSUPPORTED_PROTOCOL, false)
                    created.legacy = true
                    set { it.copy(protocol = "legacy-0.2") }
                    open(created, false)
                }
                is Negotiated.V1 -> {
                    set { it.copy(protocol = "${outcome.major}.${outcome.minor}", serverVersion = outcome.serverVersion, profile = outcome.profile) }
                    open(created, false)
                }
            }
        })
    }

    fun setMuted(muted: Boolean) {
        set { it.copy(muted = muted) }
    }

    fun end() {
        val active = call ?: return
        if (active.connected) sendNow(active, JSONObject().put("type", "END"))
        teardown(active)
        set { it.copy(phase = Phase.AVAILABLE, reason = "ended", retryable = false) }
        emit(CoreEvent.Ended(EndReason.USER))
    }

    // ---- Transport -------------------------------------------------------

    private fun open(active: Call, resume: Boolean) {
        val url = sessionUrl(active, resume)
        var socket: CoreSocket? = null
        fun current() = socket != null && active.socket === socket && call === active && !active.ended
        socket = ports.sockets.open(url, object : CoreSocketListener {
            override fun open() {
                if (!current()) return
                if (!resume) {
                    active.connected = true
                    return
                }
                val hello = if (!active.legacy) {
                    JSONObject().put("type", "RESUME").put("callId", snap.callId ?: JSONObject.NULL)
                        .put("token", active.token ?: JSONObject.NULL).put("after", active.lastSeq)
                } else {
                    JSONObject().put("token", active.token ?: JSONObject.NULL).put("after", active.lastSeq)
                }
                socket!!.send(hello.toString())
            }

            override fun message(text: String) {
                if (!current()) return
                val frame = try { JSONObject(text) } catch (_: Exception) { return }
                frame(active, socket!!, frame)
            }

            override fun closed(code: Int, reason: String) {
                if (!current()) return
                closed(active, code, resume)
            }
        })
        active.socket = socket
    }

    private fun frame(active: Call, socket: CoreSocket, frame: JSONObject) {
        val type = frame.opt("type")
        if (type == "HELLO" && !active.legacy) {
            val resumeInfo = frame.opt("resume") as? JSONObject
            (resumeInfo?.opt("token") as? String)?.let { active.token = it }
            set {
                it.copy(callId = frame.opt("callId") as? String, profile = Profile.parse(frame.opt("profile")),
                    serverVersion = frame.opt("serverVersion") as? String ?: it.serverVersion)
            }
            return
        }
        if (type == "RESUME_TOKEN" && active.legacy) {
            (frame.opt("token") as? String)?.let { active.token = it }
            return
        }
        if (type == "RESUMED") {
            if (!active.legacy) (frame.opt("token") as? String)?.let { active.token = it }
            active.connected = true
            active.detached = false
            active.attempt = 0
            active.deadline?.cancel()
            active.deadline = null
            if (active.pendingReady) sendNow(active, JSONObject().put("type", "CLIENT_READY"))
            active.pendingReady = false
            while (active.backlog.isNotEmpty()) socket.send(active.backlog.removeFirst().first)
            active.backlogSamples = 0
            derive(active)
            return
        }
        if (!frame.has("seq")) {
            // A rolling upgrade can still reach a 0.2.x server using the original wire format.
            if (active.legacy && type is String) event(active, frame)
            return
        }
        val seqValue = frame.opt("seq")
        if (seqValue !is Number || seqValue.toDouble() != Math.floor(seqValue.toDouble())) return
        val seq = seqValue.toLong()
        if (seq <= active.lastSeq) return
        if (seq != active.lastSeq + 1) {
            // A gap: resume from the last applied event and let the server replay.
            active.connected = false
            active.socket = null
            socket.close(4000, "Sequence gap")
            drop(active)
            return
        }
        active.lastSeq = seq
        (frame.opt("event") as? JSONObject)?.let { event(active, it) }
    }

    private fun closed(active: Call, code: Int, wasResume: Boolean) {
        active.connected = false
        active.socket = null
        when {
            code == Protocol.CLOSE_FORBIDDEN -> fail(ErrorCode.TARGET_UNAVAILABLE, false)
            // 4401 comes from the Android port (HTTP 401 on the upgrade). On a resume it usually means the
            // cookie of the original open expired; only a revoked pairing (access says so) asks to pair again.
            code == Protocol.CLOSE_ACCESS_DENIED ->
                if (wasResume && ports.access.status() != AccessStatus.UNPAIRED) fail(ErrorCode.RESUME_EXPIRED, true)
                else fail(ErrorCode.ACCESS_DENIED, false)
            code == Protocol.CLOSE_UNSUPPORTED -> fail(ErrorCode.UNSUPPORTED_PROTOCOL, false)
            code == Protocol.CLOSE_RESUME_REJECTED || (wasResume && code == 1008) -> fail(ErrorCode.RESUME_EXPIRED, true)
            active.token == null || code == 1000 || code == 1008 -> fail(ErrorCode.TRANSPORT_LOST, true)
            else -> drop(active)
        }
    }

    private fun drop(active: Call) {
        active.detached = true
        if (active.deadline == null) {
            active.deadline = ports.clock.schedule(Protocol.RESUME_DEADLINE_MS, Runnable {
                if (call === active && !active.ended) fail(ErrorCode.TRANSPORT_LOST, true)
            })
        }
        active.retry = ports.clock.schedule(Protocol.retryDelay(active.attempt++), Runnable {
            active.retry = null
            if (call === active && !active.ended) open(active, true)
        })
        derive(active)
    }

    private fun send(active: Call, message: JSONObject, samples: Int = 0) {
        val socket = active.socket
        val type = message.opt("type")
        if (!active.ready && type == "AUDIO") {
            // earlyMic: keep the newest earlyMicMs of speech until READY.
            active.preroll.addLast(message.toString() to samples)
            active.prerollSamples += samples
            val limit = Math.round(config.earlyMicMs.toDouble() * Protocol.CONTRACT_HZ / 1000.0)
            while (active.preroll.isNotEmpty() && active.prerollSamples > limit) active.prerollSamples -= active.preroll.removeFirst().second
            return
        }
        if (active.connected && socket != null) {
            if (socket.send(message.toString())) return
            // Refused on a live socket (send buffer full): stale speech is dropped, never replayed later.
            if (type == "AUDIO") return
        }
        if (active.detached && active.token != null && type == "AUDIO") {
            active.backlog.addLast(message.toString() to samples)
            active.backlogSamples += samples
            val limit = Math.round(config.micBacklogMs.toDouble() * active.inputHz / 1000.0)
            while (active.backlog.isNotEmpty() && active.backlogSamples > limit) active.backlogSamples -= active.backlog.removeFirst().second
        } else if (type == "CLIENT_READY") active.pendingReady = true
    }

    private fun sendNow(active: Call, message: JSONObject) {
        active.socket?.send(message.toString())
    }

    // ---- Events ----------------------------------------------------------

    private fun event(active: Call, event: JSONObject) {
        when (event.opt("type")) {
            "READY" -> {
                val first = !active.ready
                active.ready = true
                (event.opt("inputHz") as? Number)?.let { active.inputHz = it.toInt() }
                if (!active.audioStarted) {
                    active.audioStarted = true
                    val outputHz = (event.opt("outputHz") as? Number)?.toInt() ?: 24000
                    ports.audio.start(active.inputHz, outputHz, sink(active))
                    if (call !== active) return
                } else if (first && active.audioReady) {
                    // earlyMic: audio was ready before READY; now the server may hear it, oldest first.
                    send(active, JSONObject().put("type", "CLIENT_READY"))
                    while (active.preroll.isNotEmpty()) active.socket?.send(active.preroll.removeFirst().first)
                    active.prerollSamples = 0
                }
            }
            "AUDIO" -> {
                val data = event.opt("base64Data")
                if (active.audioStarted && data is String) ports.audio.enqueue(data, (event.opt("pts") as? Number)?.toLong())
            }
            "INTERRUPTION" -> {
                if (active.audioStarted) ports.audio.interrupt()
                active.playing = false
            }
            "ROUTE" -> {
                if (event.opt("switching") == true) {
                    if (active.audioStarted) ports.audio.interrupt()
                    active.playing = false
                    active.routeSwitching = true
                } else active.routeSwitching = false
            }
            "TRANSCRIPT" -> {
                val role = event.opt("role")
                val text = event.opt("text")
                if ((role == "user" || role == "assistant") && text is String) emit(CoreEvent.Transcript(role as String, text))
            }
            "TOOL" -> {
                when (event.opt("name")) {
                    "send_to_agent" -> set { it.copy(peerState = PeerState.WORKING) }
                    "stop_agent" -> set { it.copy(peerState = PeerState.IDLE) }
                }
                emit(CoreEvent.Extension("TOOL", event))
            }
            "AGENT_STATUS" -> {
                val status = event.opt("status")
                if (active.legacy && status is String) set { it.copy(peerState = Protocol.peerFromStatus(status)) }
            }
            "PEER" -> {
                val state = PeerState.values().firstOrNull { it.wire == event.opt("state") }
                if (!active.legacy && state != null) set { it.copy(peerState = state) }
            }
            "ERROR" -> {
                val code = if (!active.legacy && event.opt("code") is String) ErrorCode.fromWire(event.getString("code")) else ErrorCode.SERVER
                val retryable = if (!active.legacy && event.opt("retryable") is Boolean) event.getBoolean("retryable") else true
                return fail(code, retryable)
            }
            "ENDED" -> {
                val transferred = event.opt("reason") == "transferred"
                teardown(active)
                set { it.copy(phase = Phase.AVAILABLE, reason = if (transferred) "transferred" else "serverEnded", retryable = !transferred) }
                emit(CoreEvent.Ended(if (transferred) EndReason.TRANSFERRED else EndReason.SERVER_ENDED))
                return
            }
            else -> {
                // Unknown optional event: the cursor already advanced; the shell may use it.
                val type = event.opt("type")
                if (type is String) emit(CoreEvent.Extension(type, event))
                return
            }
        }
        derive(active)
    }

    private fun sink(active: Call): AudioSink {
        fun live() = call === active && !active.ended
        return object : AudioSink {
            override fun ready() {
                if (!live()) return
                active.audioReady = true
                // Before READY (earlyMic) the server is not listening yet: READY sends it.
                if (active.ready) send(active, JSONObject().put("type", "CLIENT_READY"))
                derive(active)
            }

            override fun mic(base64Data: String, samples: Int) {
                if (!live() || snap.muted) return
                send(active, JSONObject().put("type", "AUDIO").put("base64Data", base64Data), samples)
            }

            override fun playback(active: Boolean) = onPlayback(active)

            private fun onPlayback(on: Boolean) {
                if (!live()) return
                call!!.playing = on
                derive(call!!)
            }

            override fun failed(reason: AudioFailure) {
                if (!live()) return
                fail(if (reason == AudioFailure.MIC_DENIED) ErrorCode.MIC_DENIED else ErrorCode.AUDIO_FOCUS_LOST, reason == AudioFailure.AUDIO_FOCUS_LOST)
            }
        }
    }

    private fun derive(active: Call) {
        if (call !== active || active.ended) return
        when {
            active.routeSwitching -> set { it.copy(phase = Phase.CHECKING, reason = "route") }
            active.detached -> set { it.copy(phase = Phase.CHECKING, reason = "resume") }
            !active.ready || !active.audioReady -> set { it.copy(phase = Phase.CHECKING, reason = "connect") }
            else -> {
                active.connectDeadline?.cancel()
                active.connectDeadline = null
                live(active)
            }
        }
    }

    private fun live(active: Call) {
        when {
            active.playing -> set { it.copy(phase = Phase.SPEAKING, reason = null) }
            snap.peerState == PeerState.WORKING -> set { it.copy(phase = Phase.THINKING, reason = null) }
            else -> set { it.copy(phase = Phase.LISTENING, reason = null) }
        }
    }

    // ---- Endings ---------------------------------------------------------

    private fun fail(code: ErrorCode, retryable: Boolean) {
        val active = call
        if (active != null) teardown(active)
        failIdle(code, retryable)
        if (active != null) emit(CoreEvent.Ended(EndReason.ERROR))
    }

    private fun failIdle(code: ErrorCode, retryable: Boolean) {
        // Only the access port knows the pairing was revoked; a refused target or call is not that.
        val pairing = code == ErrorCode.ACCESS_DENIED && ports.access.status() == AccessStatus.UNPAIRED
        set { it.copy(phase = if (pairing) Phase.NEEDS_PAIRING else Phase.ERROR, reason = code.wire, retryable = retryable) }
        emit(CoreEvent.Error(code, retryable))
    }

    private fun teardown(active: Call) {
        active.ended = true
        call = null
        ++op
        active.retry?.cancel()
        active.deadline?.cancel()
        active.connectDeadline?.cancel()
        active.retry = null
        active.deadline = null
        active.connectDeadline = null
        active.backlog.clear()
        active.preroll.clear()
        active.prerollSamples = 0
        val socket = active.socket
        active.socket = null
        active.connected = false
        socket?.close(1000, "Ended")
        if (active.audioStarted) ports.audio.stop()
    }

    // ---- Helpers ---------------------------------------------------------

    private fun enc(value: String) = URLEncoder.encode(value, "UTF-8")

    private fun capabilitiesUrl(target: String) =
        "${config.baseUrl}/api/v1/plugins/${config.pluginId}/http/capabilities?target=${enc(target)}"

    private fun sessionUrl(active: Call, resume: Boolean): String {
        val base = config.baseUrl.replaceFirst(Regex("^http"), "ws") + "/api/v1/plugins/${config.pluginId}/http/session"
        val transport = if (resume) "resume" else "buffered"
        val target = enc(active.target)
        if (active.legacy) return "$base?threadId=$target&transport=$transport"
        val protocol = snap.protocol ?: "${Protocol.MAJOR}.${Protocol.MINOR}"
        return "$base?protocol=$protocol&clientCore=jvm%2F${Protocol.CORE_VERSION}&target=$target&transport=$transport"
    }

    private inline fun set(patch: (Snapshot) -> Snapshot) {
        val next = patch(snap)
        if (next == snap) return
        snap = next
        emit(CoreEvent.State(next))
    }

    private fun emit(event: CoreEvent) {
        for (listener in listeners.toList()) listener.onEvent(event)
    }
}
