// Android host for VoiceCore: confines the core to one background HandlerThread,
// so no call, socket or audio callback ever runs on the main thread (no ANR).
// Public methods are safe to call from any thread; listeners run on the executor
// the shell passes (usually the main thread for UI).
package dev.bb.voice.android

import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import dev.bb.voice.core.AccessPort
import dev.bb.voice.core.AudioPort
import dev.bb.voice.core.CallActiveException
import dev.bb.voice.core.Cancellable
import dev.bb.voice.core.Clock
import dev.bb.voice.core.CoreConfig
import dev.bb.voice.core.CoreEvent
import dev.bb.voice.core.CoreListener
import dev.bb.voice.core.CorePorts
import dev.bb.voice.core.Http
import dev.bb.voice.core.Snapshot
import dev.bb.voice.core.SocketFactory
import dev.bb.voice.core.VoiceCore
import java.util.concurrent.Executor

class CoreThread : Executor {
    private val thread = HandlerThread("bb-voice-core").apply { start() }
    val handler = Handler(thread.looper)

    override fun execute(command: Runnable) {
        if (!handler.post(command)) throw IllegalStateException("voice core thread stopped")
    }

    val clock: Clock = object : Clock {
        override fun now(): Long = SystemClock.elapsedRealtime()
        override fun schedule(delayMs: Long, task: Runnable): Cancellable {
            val token = Any()
            handler.postAtTime(task, token, SystemClock.uptimeMillis() + delayMs)
            return Cancellable { handler.removeCallbacksAndMessages(token) }
        }
    }

    fun quit() {
        thread.quitSafely()
    }
}

/**
 * Builds the core with ports that deliver every callback on [thread].
 * The shell keeps one instance per process, e.g. in its foreground service.
 */
class AndroidVoiceCore(
    private val thread: CoreThread,
    config: CoreConfig,
    http: Http,
    sockets: SocketFactory,
    audio: AudioPort,
    access: AccessPort,
) {
    // Built on the core thread: the access port may read encrypted storage.
    private lateinit var core: VoiceCore
    @Volatile private var latest: Snapshot? = null

    init {
        thread.execute {
            core = VoiceCore(CorePorts(thread.clock, http, sockets, audio, access), config)
            latest = core.snapshot()
            core.subscribe(CoreListener { event -> if (event is CoreEvent.State) latest = event.snapshot })
        }
    }

    /** The latest snapshot, readable from any thread; null until the core thread has built the core. */
    fun snapshot(): Snapshot? = latest

    /** Delivers events on [executor]. Returns a handle that unsubscribes. */
    fun subscribe(executor: Executor, listener: CoreListener): Cancellable {
        var handle: Cancellable? = null
        thread.execute {
            handle = core.subscribe(CoreListener { event -> executor.execute { listener.onEvent(event) } })
            executor.execute { listener.onEvent(CoreEvent.State(core.snapshot())) }
        }
        return Cancellable { thread.execute { handle?.cancel() } }
    }

    fun check(target: String) = thread.execute { core.check(target) }
    fun pair(code: String) = thread.execute { core.pair(code) }
    fun unpair() = thread.execute { core.unpair() }
    fun setMuted(muted: Boolean) = thread.execute { core.setMuted(muted) }
    fun end() = thread.execute { core.end() }

    /** A call to another target is reported through [onBusy] on the core thread. */
    @JvmOverloads
    fun start(target: String, onBusy: Runnable? = null) = thread.execute {
        try {
            core.start(target)
        } catch (_: CallActiveException) {
            onBusy?.run()
        }
    }
}
