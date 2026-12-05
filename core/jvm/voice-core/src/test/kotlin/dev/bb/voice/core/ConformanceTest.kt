// Runs contract/v1/fixtures/traces against the JVM core with fake ports.
// Same rules as core/ts/test/conformance.test.ts; see contract/v1/fixtures/README.md.
package dev.bb.voice.core

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized
import java.io.File
import java.net.URI
import java.net.URLDecoder

/** org.json values → plain Kotlin values, numbers as Double, so expectations compare structurally. */
fun plain(value: Any?): Any? = when (value) {
    null, JSONObject.NULL -> null
    is JSONObject -> value.keySet().associateWith { plain(value.opt(it)) }
    is JSONArray -> (0 until value.length()).map { plain(value.opt(it)) }
    is Number -> value.toDouble()
    else -> value
}

val FIXTURES = File(System.getProperty("fixtures") ?: "../../../contract/v1/fixtures")
const val BASE = "https://bb.test"

class Harness(config: JSONObject?) {
    private class Timer(val id: Int, val due: Long, val task: Runnable)
    private class Request(val url: String, val callback: HttpCallback) { var answered = false }
    private class Sock(val url: String, val listener: CoreSocketListener) { var closedBy: Int? = null; var full = false }

    var now = 0L
    private val timers = ArrayList<Timer>()
    private var nextTimer = 1
    private val requests = ArrayList<Request>()
    private val requestLog = ArrayList<String>()
    private val sockets = ArrayList<Sock>()
    private val openedLog = ArrayList<String>()
    private val sentLog = ArrayList<Any?>()
    private val closedLog = ArrayList<Int>()
    private val audioLog = ArrayList<String>()
    private var sink: AudioSink? = null
    private val events = ArrayList<CoreEvent>()
    private var pairing: ((Boolean) -> Unit)? = null
    var access: AccessStatus = when (config?.optString("access")) {
        "unpaired" -> AccessStatus.UNPAIRED
        "paired" -> AccessStatus.PAIRED
        else -> AccessStatus.HOST
    }
    val core: VoiceCore

    init {
        val ports = CorePorts(
            clock = object : Clock {
                override fun now() = now
                override fun schedule(delayMs: Long, task: Runnable): Cancellable {
                    val timer = Timer(nextTimer++, now + delayMs, task)
                    timers.add(timer)
                    return Cancellable { timers.remove(timer) }
                }
            },
            http = object : Http {
                override fun getJson(url: String, callback: HttpCallback) {
                    requests.add(Request(url, callback))
                    requestLog.add(url.removePrefix(BASE))
                }
            },
            sockets = object : SocketFactory {
                override fun open(url: String, listener: CoreSocketListener): CoreSocket {
                    val record = Sock(url, listener)
                    sockets.add(record)
                    openedLog.add(url)
                    return object : CoreSocket {
                        override fun send(text: String): Boolean {
                            if (record.closedBy != null || record.full) return false
                            sentLog.add(plain(JSONObject(text)))
                            return true
                        }

                        override fun close(code: Int, reason: String) {
                            if (record.closedBy != null) return
                            record.closedBy = code
                            closedLog.add(code)
                        }
                    }
                }
            },
            audio = object : AudioPort {
                override fun start(inputHz: Int, outputHz: Int, sink: AudioSink) {
                    this@Harness.sink = sink
                    audioLog.add("start:$inputHz/$outputHz")
                }
                override fun enqueue(base64Data: String, pts: Long?) {
                    audioLog.add("enqueue:$base64Data" + (if (pts == null) "" else "@$pts"))
                }
                override fun interrupt() { audioLog.add("interrupt") }
                override fun stop() { audioLog.add("stop") }
            },
            access = object : AccessPort {
                override fun status() = access
                override fun pair(code: String, callback: PairCallback) {
                    pairing = { ok ->
                        if (ok) access = AccessStatus.PAIRED
                        callback.done(ok, if (ok) null else "rejected")
                    }
                }
                override fun unpair() { access = AccessStatus.UNPAIRED }
            },
        )
        val backlog = config?.optLong("micBacklogMs", Protocol.MIC_BACKLOG_MS) ?: Protocol.MIC_BACKLOG_MS
        core = VoiceCore(ports, CoreConfig(BASE, allowLegacy = config?.optBoolean("allowLegacy") == true, micBacklogMs = backlog,
            earlyMic = config?.optBoolean("earlyMic") == true,
            earlyMicMs = config?.optLong("earlyMicMs", Protocol.EARLY_MIC_MS) ?: Protocol.EARLY_MIC_MS,
            connectDeadlineMs = config?.optLong("connectDeadlineMs", Protocol.CONNECT_DEADLINE_MS) ?: Protocol.CONNECT_DEADLINE_MS))
        core.subscribe(CoreListener { events.add(it) })
    }

    private fun advance(ms: Long) {
        val end = now + ms
        while (true) {
            val due = timers.filter { it.due <= end }.minWithOrNull(compareBy<Timer>({ it.due }, { it.id })) ?: break
            timers.remove(due)
            now = due.due
            due.task.run()
        }
        now = end
    }

    private fun socket(step: JSONObject): Sock = if (step.has("index")) sockets[step.getInt("index")] else sockets.last()

    private fun eventJson(event: CoreEvent): Any? = when (event) {
        is CoreEvent.Error -> mapOf("type" to "error", "code" to event.code.wire, "retryable" to event.retryable)
        is CoreEvent.Ended -> mapOf("type" to "ended", "reason" to event.reason.wire)
        is CoreEvent.Transcript -> mapOf("type" to "transcript", "role" to event.role, "text" to event.text)
        is CoreEvent.State -> null
        is CoreEvent.Extension -> mapOf("type" to "extension", "event" to plain(event.event))
    }

    private fun query(uri: URI): Map<String, String> = (uri.rawQuery ?: "").split("&").filter { it.isNotEmpty() }.associate {
        val (k, v) = it.split("=", limit = 2)
        URLDecoder.decode(k, "UTF-8") to URLDecoder.decode(v, "UTF-8")
    }

    fun run(step: JSONObject, at: Int) {
        val where = "step $at: $step"
        when {
            step.has("call") -> {
                val thrown = try {
                    when (step.getString("call")) {
                        "start" -> core.start(step.getString("target"))
                        "check" -> core.check(step.getString("target"))
                        "end" -> core.end()
                        "setMuted" -> core.setMuted(step.getBoolean("value"))
                        "pair" -> core.pair(step.getString("code"))
                        "unpair" -> core.unpair()
                        else -> error("unknown call")
                    }
                    null
                } catch (e: CallActiveException) {
                    e.code
                }
                assertEquals(where, step.opt("throws") as? String, thrown)
            }
            step.has("http") -> {
                val pending = requests.firstOrNull { !it.answered } ?: error("$where: no pending request")
                pending.answered = true
                val http = step.opt("http")
                if (http == JSONObject.NULL) pending.callback.done(null)
                else {
                    http as JSONObject
                    val body = if (http.has("bodyRef")) JSONObject(File(FIXTURES, http.getString("bodyRef") + ".json").readText()) else http.opt("body")
                    pending.callback.done(HttpResult(http.getInt("status"), body))
                }
            }
            step.has("access") && step.getString("access") == "revoke" -> access = AccessStatus.UNPAIRED
            step.has("access") -> {
                val pending = pairing ?: error("$where: no pending pairing")
                pairing = null
                pending(step.getString("access") == "ok")
            }
            step.has("socket") -> {
                val record = socket(step)
                if (step.getString("socket") == "open") record.listener.open()
                else if (step.getString("socket") == "full" || step.getString("socket") == "drained") record.full = step.getString("socket") == "full"
                else record.listener.closed(step.getInt("code"), step.optString("reason", ""))
            }
            step.has("server") -> socket(step).listener.message(step.getJSONObject("server").toString())
            step.has("audio") -> {
                val s = sink!!
                when (step.getString("audio")) {
                    "ready" -> s.ready()
                    "playing" -> s.playback(true)
                    "idle" -> s.playback(false)
                    "micDenied" -> s.failed(AudioFailure.MIC_DENIED)
                    "focusLost" -> s.failed(AudioFailure.AUDIO_FOCUS_LOST)
                    else -> error("unknown audio")
                }
            }
            step.has("mic") -> {
                val mic = step.getJSONObject("mic")
                sink!!.mic(mic.getString("data"), mic.getInt("samples"))
            }
            step.has("advance") -> advance(step.getLong("advance"))
            step.has("expect") -> {
                val snapshot = plain(core.snapshot().toJson()) as Map<*, *>
                val want = step.getJSONObject("expect")
                for (key in want.keySet()) assertEquals("$where key $key", plain(want.opt(key)), snapshot[key])
            }
            step.has("expectSent") -> {
                assertEquals(where, plain(step.getJSONArray("expectSent")), sentLog.toList())
                sentLog.clear()
            }
            step.has("expectOpened") -> {
                val want = step.getJSONArray("expectOpened")
                val opened = openedLog.map { URI(it) }
                openedLog.clear()
                assertEquals(where, want.length(), opened.size)
                for (i in 0 until want.length()) {
                    val item = want.getJSONObject(i)
                    val uri = opened[i]
                    assertEquals(where, "wss://bb.test/api/v1/plugins/voice-mode/http/" + item.optString("path", "session"), "${uri.scheme}://${uri.host}${uri.path}")
                    val q = query(uri)
                    val wantQuery = item.getJSONObject("query")
                    for (key in wantQuery.keySet()) assertEquals("$where query $key", plain(wantQuery.opt(key)), q[key])
                }
            }
            step.has("expectRequests") -> {
                assertEquals(where, plain(step.getJSONArray("expectRequests")), requestLog.toList())
                requestLog.clear()
            }
            step.has("expectAudio") -> {
                assertEquals(where, plain(step.getJSONArray("expectAudio")), audioLog.toList())
                audioLog.clear()
            }
            step.has("expectEvents") -> {
                val got = events.mapNotNull { eventJson(it) }.map { (it as Map<*, *>).mapValues { (_, v) -> if (v is Number) v.toDouble() else v } }
                events.clear()
                assertEquals(where, plain(step.getJSONArray("expectEvents")), got)
            }
            step.has("expectClosed") -> {
                assertEquals(where, plain(step.getJSONArray("expectClosed")), closedLog.map { it.toDouble() })
                closedLog.clear()
            }
            else -> error("$where: unknown step")
        }
    }
}

@RunWith(Parameterized::class)
class ConformanceTest(private val file: String) {
    companion object {
        @JvmStatic
        @Parameterized.Parameters(name = "{0}")
        fun traces(): List<Array<Any>> =
            File(FIXTURES, "traces").listFiles { f -> f.name.endsWith(".json") }!!.map { it.name }.sorted().map { arrayOf<Any>(it) }
    }

    @Test
    fun trace() {
        val trace = JSONObject(File(FIXTURES, "traces/$file").readText())
        val harness = Harness(trace.optJSONObject("config"))
        val steps = trace.getJSONArray("steps")
        for (i in 0 until steps.length()) harness.run(steps.getJSONObject(i), i)
    }
}

class TraceCountTest {
    @Test
    fun hasTraces() {
        assertTrue(File(FIXTURES, "traces").listFiles()!!.size > 10)
    }
}
