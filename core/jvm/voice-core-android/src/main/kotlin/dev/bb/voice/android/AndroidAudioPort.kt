// AudioPort for Android 9+: AudioRecord (voice communication, AEC/NS), AudioTrack and
// transient audio focus with ducking, as bb-car-voice VoiceAudio did. Playback now goes
// through the shared JitterBuffer and Audibility gate, so the core sees the same
// "speaking" boundaries as the web client. Capture and playback run on their own threads;
// sink callbacks are posted to the core thread.
package dev.bb.voice.android

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.util.Base64
import dev.bb.voice.core.AudioFailure
import dev.bb.voice.core.AudioPort
import dev.bb.voice.core.AudioSink
import dev.bb.voice.core.Audibility
import dev.bb.voice.core.JitterBuffer
import dev.bb.voice.core.Pcm
import java.io.InputStream

/** A test microphone: 16-bit mono PCM at the call's input rate, e.g. a fixture asset. */
fun interface MicSource {
    /** The stream for this call, or null to use the real microphone. */
    @Throws(java.io.IOException::class)
    fun open(): InputStream?
}

/**
 * A copy of the model's speech for the shell (answer replay, test recordings).
 * Called on the core thread in arrival order; keep it short.
 */
interface PlaybackTap {
    /** One received frame: 16-bit mono PCM at the output rate, its pts if sent, and whether it is audible. */
    fun received(pcm: ByteArray, pts: Long?, audible: Boolean)
    /** Barge-in or route switch: frames received so far will not be played. */
    fun interrupted()
}

class AndroidAudioPort @JvmOverloads constructor(
    context: Context,
    private val thread: CoreThread,
    /** Replaces the microphone for stand tests. Null in production. */
    private val fixture: MicSource? = null,
    /** Receives the model's speech as it arrives. Null when the shell does not need it. */
    private val tap: PlaybackTap? = null,
) : AudioPort {
    private val audioManager = context.applicationContext.getSystemService(AudioManager::class.java)
    private val lock = Object()
    @Volatile private var session: Session? = null

    private inner class Session(val inputHz: Int, val outputHz: Int, val sink: AudioSink) {
        @Volatile var running = true
        /** Another app holds focus for a moment (phone call, navigation prompt): no mic, no playback. */
        @Volatile var paused = false
        /** Set when open() finished; whoever comes last (open or stop) releases the devices. */
        var openDone = false
        var recorder: AudioRecord? = null
        var track: AudioTrack? = null
        var echo: AcousticEchoCanceler? = null
        var noise: NoiseSuppressor? = null
        var focus: AudioFocusRequest? = null
        var mic: InputStream? = null
        val jitter = JitterBuffer(outputHz)
        val gate = Audibility(Math.round(Audibility.AUDIBLE_HOLD * outputHz).toInt(), Audibility.AUDIBLE_RMS)
        /** Samples rendered so far: the playout clock JitterBuffer measures arrival against. */
        var clock = 0L
        var capture: Thread? = null
        var playback: Thread? = null
    }

    override fun start(inputHz: Int, outputHz: Int, sink: AudioSink) {
        stop()
        val s = Session(inputHz, outputHz, sink)
        session = s
        // Device setup can block for tens of milliseconds: keep it off the core thread.
        Thread({ open(s) }, "bb-voice-audio-open").start()
    }

    private fun post(s: Session, block: AudioSink.() -> Unit) = thread.execute { if (session === s) s.sink.block() }

    private fun open(s: Session) {
        try {
            openDevices(s)
        } finally {
            val stopped = synchronized(s) {
                s.openDone = true
                !s.running
            }
            if (stopped) release(s)
        }
    }

    private fun openDevices(s: Session) {
        try {
            val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANT)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                .setOnAudioFocusChangeListener { change ->
                    when (change) {
                        AudioManager.AUDIOFOCUS_LOSS -> post(s) { failed(AudioFailure.AUDIO_FOCUS_LOST) }
                        // The mic would hear the other app and the model would talk over it: pause both ways.
                        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                            s.paused = true
                            synchronized(lock) { s.jitter.flush() }
                        }
                        AudioManager.AUDIOFOCUS_GAIN -> s.paused = false
                    }
                }.build()
            s.focus = focus
            if (audioManager.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
                return post(s) { failed(AudioFailure.AUDIO_FOCUS_LOST) }
            }
            val frameBytes = s.inputHz / 50 * 2
            s.mic = fixture?.open()
            if (s.mic == null) {
                val min = AudioRecord.getMinBufferSize(s.inputHz, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
                val recorder = AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, s.inputHz, AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT, maxOf(min, frameBytes * 4))
                s.recorder = recorder
                if (recorder.state != AudioRecord.STATE_INITIALIZED) return post(s) { failed(AudioFailure.MIC_DENIED) }
                val id = recorder.audioSessionId
                if (AcousticEchoCanceler.isAvailable()) s.echo = AcousticEchoCanceler.create(id)?.apply { enabled = true }
                if (NoiseSuppressor.isAvailable()) s.noise = NoiseSuppressor.create(id)?.apply { enabled = true }
                recorder.startRecording()
                if (recorder.recordingState != AudioRecord.RECORDSTATE_RECORDING) return post(s) { failed(AudioFailure.MIC_DENIED) }
            }
            val format = AudioFormat.Builder().setSampleRate(s.outputHz).setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build()
            val minOut = AudioTrack.getMinBufferSize(s.outputHz, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
            val track = AudioTrack.Builder()
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANT)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                .setAudioFormat(format).setBufferSizeInBytes(maxOf(minOut, s.outputHz / 50 * 2 * 6)).build()
            s.track = track
            track.play()
            if (!s.running) return
            s.capture = Thread({ capture(s, frameBytes) }, "bb-voice-mic").apply { start() }
            s.playback = Thread({ play(s) }, "bb-voice-speaker").apply { start() }
            post(s) { ready() }
        } catch (e: SecurityException) {
            post(s) { failed(AudioFailure.MIC_DENIED) }
        } catch (e: Exception) {
            post(s) { failed(AudioFailure.MIC_DENIED) }
        }
    }

    private fun capture(s: Session, frameBytes: Int) {
        val frame = ByteArray(frameBytes)
        try {
            var next = android.os.SystemClock.elapsedRealtime()
            while (s.running) {
                var pos = 0
                while (s.running && pos < frameBytes) {
                    val mic = s.mic
                    val n = if (mic != null) mic.read(frame, pos, frameBytes - pos) else s.recorder!!.read(frame, pos, frameBytes - pos)
                    if (n < 0 && mic != null) {
                        java.util.Arrays.fill(frame, pos, frameBytes, 0)
                        pos = frameBytes
                        break
                    }
                    if (n <= 0) throw java.io.IOException("mic read $n")
                    pos += n
                }
                if (!s.running) break
                if (s.paused) continue
                val data = Base64.encodeToString(frame, Base64.NO_WRAP)
                post(s) { mic(data, frameBytes / 2) }
                if (s.mic != null) {
                    next += 20
                    Thread.sleep(maxOf(0L, next - android.os.SystemClock.elapsedRealtime()))
                }
            }
        } catch (e: Exception) {
            if (s.running) post(s) { failed(AudioFailure.MIC_DENIED) }
        }
    }

    private fun play(s: Session) {
        val block = FloatArray(s.outputHz / 50)
        val pcm = ShortArray(block.size)
        try {
            while (s.running) {
                val changed: Boolean
                val audible: Boolean
                synchronized(lock) {
                    s.jitter.render(block, s.clock)
                    s.clock += block.size
                    changed = s.gate.update(s.jitter.level, block.size)
                    audible = s.gate.audible
                }
                if (changed) post(s) { playback(audible) }
                val bytes = Pcm.fromFloat(block)
                for (i in pcm.indices) pcm[i] = ((bytes[2 * i].toInt() and 0xff) or (bytes[2 * i + 1].toInt() shl 8)).toShort()
                var offset = 0
                // A blocking write paces the loop at the device clock.
                while (s.running && offset < pcm.size) {
                    val n = s.track!!.write(pcm, offset, pcm.size - offset, AudioTrack.WRITE_BLOCKING)
                    if (n < 0) throw java.io.IOException("track write $n")
                    offset += n
                }
            }
        } catch (e: Exception) {
            if (s.running) post(s) { failed(AudioFailure.AUDIO_FOCUS_LOST) }
        }
    }

    override fun enqueue(base64Data: String, pts: Long?) {
        val s = session ?: return
        if (s.paused) return
        val bytes = Base64.decode(base64Data, Base64.DEFAULT)
        tap?.received(bytes, pts, audible(bytes))
        val samples = Pcm.toFloat(bytes)
        synchronized(lock) {
            // An empty frame with pts marks a silent stretch the sender skipped.
            if (samples.isEmpty()) { if (pts != null) s.jitter.end(pts, s.clock) }
            else s.jitter.push(samples, pts, s.clock)
        }
    }

    override fun interrupt() {
        val s = session ?: return
        synchronized(lock) { s.jitter.flush() }
        tap?.interrupted()
    }

    /** Same threshold the car client used before the shared core: any sample above 220. */
    private fun audible(pcm: ByteArray): Boolean {
        var i = 1
        while (i < pcm.size) {
            if (Math.abs((pcm[i].toInt() shl 8) or (pcm[i - 1].toInt() and 0xff)) > 220) return true
            i += 2
        }
        return false
    }

    override fun stop() {
        val s = session ?: return
        session = null
        val opened = synchronized(s) {
            s.running = false
            s.openDone
        }
        // Joining device threads can take hundreds of milliseconds: release off the core thread.
        if (opened) Thread({ release(s) }, "bb-voice-audio-release").start()
    }

    private fun release(s: Session) {
        s.running = false
        try { s.recorder?.takeIf { it.recordingState == AudioRecord.RECORDSTATE_RECORDING }?.stop() } catch (_: Exception) {}
        try { s.track?.pause(); s.track?.flush() } catch (_: Exception) {}
        for (t in listOf(s.capture, s.playback)) try { t?.join(600) } catch (_: InterruptedException) { Thread.currentThread().interrupt() }
        s.echo?.release()
        s.noise?.release()
        s.recorder?.release()
        s.track?.release()
        try { s.mic?.close() } catch (_: Exception) {}
        s.focus?.let { audioManager.abandonAudioFocusRequest(it) }
    }
}
