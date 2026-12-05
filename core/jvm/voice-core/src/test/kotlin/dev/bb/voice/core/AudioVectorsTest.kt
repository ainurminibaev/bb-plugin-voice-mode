// Audio vectors shared with core/ts: contract/v1/fixtures/audio/cases.json.
package dev.bb.voice.core

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

class AudioVectorsTest {
    private val cases = JSONObject(File(FIXTURES, "audio/cases.json").readText())

    /** LCG noise in [-amp, amp), the same integer recipe as the TS test. */
    private fun noise(seed: Long, n: Int, amp: Double): FloatArray {
        val out = FloatArray(n)
        var x = seed and 0xffffffffL
        for (i in 0 until n) {
            x = (x * 1664525L + 1013904223L) and 0xffffffffL
            out[i] = ((((x ushr 16) - 32768).toDouble() / 32768) * amp).toFloat()
        }
        return out
    }

    private fun fnv(start: Int, out: FloatArray): Int {
        var hash = start
        for (v in out) {
            val q = maxOf(-32768.0, minOf(32767.0, Math.floor(v.toDouble() * 32768 + 0.5))).toInt() and 0xffff
            hash = (hash xor (q and 0xff)) * 16777619
            hash = (hash xor (q ushr 8)) * 16777619
        }
        return hash
    }

    private fun runJitter(c: JSONObject): Map<String, Any?> {
        val jb = JitterBuffer(c.getInt("rate"))
        var now = 0L
        var hash = 0x811c9dc5.toInt()
        var blocks = 0
        var audibleBlocks = 0
        val out = FloatArray(128)
        val ops = c.getJSONArray("ops")
        for (i in 0 until ops.length()) {
            val op = ops.getJSONObject(i)
            when {
                op.has("push") -> {
                    val p = op.getJSONObject("push")
                    val pts = if (p.isNull("pts")) null else p.getLong("pts")
                    jb.push(noise(p.getLong("seed"), p.getInt("n"), p.optDouble("amp", 0.5)), pts, now)
                }
                op.has("end") -> jb.end(op.getJSONObject("end").getLong("pts"), now)
                op.has("flush") -> jb.flush()
                op.has("advance") -> now += op.getJSONObject("advance").getLong("samples")
                else -> repeat(op.getJSONObject("render").getInt("blocks")) {
                    jb.render(out, now)
                    hash = fnv(hash, out)
                    if (jb.level > 0.004) audibleBlocks++
                    now += 128
                    blocks++
                }
            }
        }
        val s = jb.stats
        return mapOf(
            "hash" to String.format("%08x", hash), "blocks" to blocks.toDouble(), "audibleBlocks" to audibleBlocks.toDouble(),
            "target" to jb.target, "state" to jb.state.toDouble(),
            "stats" to mapOf(
                "underruns" to s.underruns.toDouble(), "stalled" to s.stalled.toDouble(), "late" to s.late.toDouble(),
                "trimmed" to s.trimmed.toDouble(), "spurts" to s.spurts.toDouble(), "pauseShift" to s.pauseShift, "flushes" to s.flushes.toDouble(),
            ),
        )
    }

    private fun hex(bytes: ByteArray) = bytes.joinToString("") { String.format("%02x", it.toInt() and 0xff) }
    private fun unhex(s: String) = ByteArray(s.length / 2) { s.substring(2 * it, 2 * it + 2).toInt(16).toByte() }

    @Test
    fun jitter() {
        val list = cases.getJSONArray("jitter")
        for (i in 0 until list.length()) {
            val c = list.getJSONObject(i)
            assertEquals("jitter ${c.getString("name")}", plain(c.getJSONObject("expect")), runJitter(c))
        }
    }

    @Test
    fun pcm() {
        val list = cases.getJSONArray("pcm")
        for (i in 0 until list.length()) {
            val c = list.getJSONObject(i)
            val got: Map<String, Any?> = if (c.has("floats")) {
                val f = c.getJSONArray("floats")
                mapOf("hex" to hex(Pcm.fromFloat(FloatArray(f.length()) { f.getDouble(it).toFloat() })))
            } else {
                mapOf("floats" to Pcm.toFloat(unhex(c.getString("hex"))).map { it.toDouble() })
            }
            assertEquals("pcm ${c.getString("name")}", plain(c.getJSONObject("expect")), got)
        }
    }

    @Test
    fun audibility() {
        val list = cases.getJSONArray("audibility")
        for (i in 0 until list.length()) {
            val c = list.getJSONObject(i)
            val gate = Audibility(c.getInt("hold"), Audibility.AUDIBLE_RMS)
            val levels = c.getJSONArray("levels")
            val changes = ArrayList<Double>()
            for (j in 0 until levels.length()) {
                val pair = levels.get(j) as JSONArray
                if (gate.update(pair.getDouble(0), pair.getInt(1))) changes.add(j.toDouble())
            }
            assertEquals("audibility ${c.getString("name")}", plain(c.getJSONObject("expect")), mapOf("changes" to changes))
        }
    }
}
