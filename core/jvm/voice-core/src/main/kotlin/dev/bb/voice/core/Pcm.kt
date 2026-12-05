package dev.bb.voice.core

/** PCM16LE mono codec, contract section 8. Mirrors core/ts/src/pcm.ts. */
object Pcm {
    @JvmStatic
    fun toFloat(bytes: ByteArray): FloatArray {
        val n = bytes.size / 2
        val out = FloatArray(n)
        for (i in 0 until n) {
            val s = (bytes[2 * i].toInt() and 0xff) or (bytes[2 * i + 1].toInt() shl 8)
            out[i] = (s.toShort().toDouble() / 0x8000).toFloat()
        }
        return out
    }

    @JvmStatic
    fun fromFloat(input: FloatArray, count: Int = input.size): ByteArray {
        val out = ByteArray(count * 2)
        for (i in 0 until count) {
            val x = maxOf(-1.0, minOf(1.0, input[i].toDouble()))
            val s = (if (x < 0) x * 0x8000 else x * 0x7fff).toInt()
            out[2 * i] = (s and 0xff).toByte()
            out[2 * i + 1] = ((s shr 8) and 0xff).toByte()
        }
        return out
    }

    /** Root mean square, as the web mic meter computes it. */
    @JvmStatic
    fun rms(input: FloatArray, count: Int = input.size): Double {
        if (count == 0) return 0.0
        var energy = 0.0
        for (i in 0 until count) {
            val x = maxOf(-1.0, minOf(1.0, input[i].toDouble()))
            energy += x * x
        }
        return Math.sqrt(energy / count)
    }
}
