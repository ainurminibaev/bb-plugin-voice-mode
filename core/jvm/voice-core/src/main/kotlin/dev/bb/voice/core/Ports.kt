// Platform ports, the same as core/ts/src/ports.ts. All callbacks must arrive on the
// core's own thread (see VoiceCore). The core ignores callbacks of an older generation.
package dev.bb.voice.core

fun interface Cancellable {
    fun cancel()
}

interface Clock {
    fun now(): Long
    fun schedule(delayMs: Long, task: Runnable): Cancellable
}

class HttpResult(@JvmField val status: Int, @JvmField val body: Any?)

fun interface HttpCallback {
    /** result is null on a network failure. */
    fun done(result: HttpResult?)
}

interface Http {
    /** GET with the shell's BB credentials. Calls back exactly once, never synchronously. */
    fun getJson(url: String, callback: HttpCallback)
}

interface CoreSocketListener {
    fun open()
    fun message(text: String)
    fun closed(code: Int, reason: String)
}

interface CoreSocket {
    fun send(text: String): Boolean
    fun close(code: Int, reason: String)
}

interface SocketFactory {
    /** Opens a WebSocket with the shell's BB credentials. Must not call the listener synchronously. */
    fun open(url: String, listener: CoreSocketListener): CoreSocket
}

enum class AudioFailure(val code: String) { MIC_DENIED("micDenied"), AUDIO_FOCUS_LOST("audioFocusLost") }

interface AudioSink {
    fun ready()
    /** One captured PCM16LE frame, base64, and its sample count. */
    fun mic(base64Data: String, samples: Int)
    fun playback(active: Boolean)
    fun failed(reason: AudioFailure)
}

interface AudioPort {
    fun start(inputHz: Int, outputHz: Int, sink: AudioSink)
    fun enqueue(base64Data: String, pts: Long?)
    fun interrupt()
    /** Releases mic, player and audio focus. Idempotent. */
    fun stop()
}

enum class AccessStatus { PAIRED, UNPAIRED, HOST }

fun interface PairCallback {
    fun done(ok: Boolean, reason: String?)
}

interface AccessPort {
    fun status(): AccessStatus
    /** Redeems a one-time code. Codes never reach events or logs. */
    fun pair(code: String, callback: PairCallback)
    fun unpair()
}

class CorePorts(
    @JvmField val clock: Clock,
    @JvmField val http: Http,
    @JvmField val sockets: SocketFactory,
    @JvmField val audio: AudioPort,
    @JvmField val access: AccessPort,
)
