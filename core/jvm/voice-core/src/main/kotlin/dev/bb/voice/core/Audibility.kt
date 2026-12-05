package dev.bb.voice.core

/** Mirrors core/ts/src/audibility.ts: playback counts as audible above rms 0.004, with a 0.35 s hold. */
class Audibility(@JvmField val hold: Int, @JvmField val threshold: Double) {
    var audible = false
        private set
    private var quiet = 0L

    /** Returns true when the state changed. */
    fun update(level: Double, samples: Int): Boolean {
        if (level > threshold) {
            quiet = 0
            if (audible) return false
            audible = true
            return true
        }
        quiet += samples
        if (!audible || quiet < hold) return false
        audible = false
        return true
    }

    companion object {
        const val AUDIBLE_RMS = 0.004
        const val AUDIBLE_HOLD = 0.35
    }
}
