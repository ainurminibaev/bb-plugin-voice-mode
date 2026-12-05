// Adaptive playout buffer, ported line by line from core/ts/src/jitter.ts (the web client's buffer).
// Arithmetic follows JavaScript: values are computed in double and stored to float only where the
// TypeScript code writes into a Float32Array, so both runtimes produce bit-identical output
// (contract/v1/fixtures/audio/cases.json). See the TypeScript file for the design notes.
package dev.bb.voice.core

class JitterBuffer(@JvmField val rate: Int) {
    private class Item(val pts: Double, val d: FloatArray?, val a: Double)

    class Stats {
        @JvmField var underruns = 0L
        @JvmField var stalled = 0L
        @JvmField var late = 0L
        @JvmField var trimmed = 0L
        @JvmField var spurts = 0L
        @JvmField var pauseShift = 0.0
        @JvmField var flushes = 0L
    }

    val minTarget = Math.round(0.06 * rate).toDouble()
    val maxTarget = Math.round(0.5 * rate).toDouble()
    val margin = (Math.round(0.02 * rate) + 128).toDouble()
    val fixedStart = Math.round(0.14 * rate).toDouble()
    val fade = Math.round(0.003 * rate).toInt()
    val minPause = Math.round(0.08 * rate).toDouble()
    val maxStall = Math.round(1.5 * rate).toDouble()
    val maxBacklog = Math.round(1.5 * rate).toDouble()

    private val q = ArrayList<Item>()
    private var qo = 0
    /** 0 idle/pause, 1 waiting for a scheduled start, 2 playing, 3 underrun. */
    var state = 0
        private set
    private var startAt = -1.0
    private var readPts = 0.0
    private var lastEnd: Double? = null
    private var pauseAt = -1.0
    private var pausePts = 0.0
    private var stallAt = 0.0
    private var stallArrival = -1.0
    private var ptsMode: Boolean? = null
    private var fadeIn = false
    var target = Math.round(0.15 * rate).toDouble()
        private set
    private var bucketAt = -1.0
    private var bucketMin = Double.POSITIVE_INFINITY
    private var bucketMax = Double.NEGATIVE_INFINITY
    private val mins = ArrayList<Double>()
    private val maxs = ArrayList<Double>()
    var level = 0.0
        private set
    @JvmField val stats = Stats()

    private fun observe(transit: Double, now: Double) {
        if (bucketAt < 0) bucketAt = now
        if (now - bucketAt >= rate) {
            maxs.add(bucketMax - base())
            mins.add(bucketMin)
            if (mins.size > 10) mins.removeAt(0)
            if (maxs.size > 30) maxs.removeAt(0)
            bucketAt = now
            bucketMin = Double.POSITIVE_INFINITY
            bucketMax = Double.NEGATIVE_INFINITY
        }
        bucketMin = Math.min(bucketMin, transit)
        bucketMax = Math.max(bucketMax, transit)
        var spread = bucketMax - base()
        for (m in maxs) spread = Math.max(spread, m)
        val floor = if (maxs.size < 2) Math.round(0.15 * rate).toDouble() else minTarget
        target = Math.min(maxTarget, Math.max(floor, jsRound(spread + margin)))
    }

    private fun base(): Double {
        var b = bucketMin
        for (m in mins) b = Math.min(b, m)
        return b
    }

    fun buffered(): Double {
        var n = -qo.toDouble()
        for (item in q) {
            val d = item.d ?: break
            n += d.size
        }
        return Math.max(0.0, n)
    }

    fun push(input: FloatArray, ptsIn: Long?, nowIn: Long) {
        val now = nowIn.toDouble()
        var data = input
        if (ptsMode == null) ptsMode = ptsIn != null
        var pts: Double
        if (ptsIn == null || ptsMode != true) pts = lastEnd ?: 0.0
        else {
            pts = ptsIn.toDouble()
            observe(now - pts, now)
        }
        val floor = if (state == 2 || state == 3) Math.max(readPts, lastEnd ?: Double.NEGATIVE_INFINITY) else (lastEnd ?: Double.NEGATIVE_INFINITY)
        if (pts < floor) {
            val cut = floor - pts
            if (cut >= data.size) {
                stats.late++
                return
            }
            data = data.copyOfRange(cut.toInt(), data.size)
            pts = floor
        }
        q.add(Item(pts, data, now))
        lastEnd = pts + data.size
        if (state == 3 && stallArrival < 0) stallArrival = now
        if (state == 0 && q.size == 1) schedule(now)
    }

    /** The sender stopped at `pts` because the rest is silence. */
    fun end(ptsIn: Long, nowIn: Long) {
        if (ptsMode == false) return
        var pts = ptsIn.toDouble()
        val last = lastEnd
        if (last != null && pts < last) pts = last
        q.add(Item(pts, null, nowIn.toDouble()))
        lastEnd = pts
    }

    /** Drop everything queued (barge-in). Fades out within a few ms. */
    fun flush() {
        val tail = FloatArray(fade)
        var k = 0
        if (state == 2) {
            var o = qo
            for (item in q) {
                val d = item.d ?: break
                if (item.pts + o != readPts + k) break
                while (k < tail.size && o < d.size) tail[k++] = d[o++]
                if (k >= tail.size) break
                o = 0
            }
        }
        q.clear()
        qo = 0
        lastEnd = null
        pauseAt = -1.0
        stats.flushes++
        if (k > 0) {
            for (j in 0 until k) tail[j] = (tail[j] * ((k - j - 1).toDouble() / k)).toFloat()
            q.add(Item(readPts, tail.copyOfRange(0, k), 0.0))
            q.add(Item(readPts + k, null, 0.0))
            lastEnd = readPts + k
        } else state = 0
    }

    /** Choose when the first queued frame of a new talk spurt plays. */
    private fun schedule(now: Double) {
        val first = q.firstOrNull() ?: return
        if (first.d == null) return
        val start: Double
        if (ptsMode == true) {
            val wanted = Math.max(now, first.pts + base() + target)
            if (pauseAt >= 0) {
                val natural = pauseAt + (first.pts - pausePts)
                val shortest = pauseAt + Math.min(Math.max(0.0, natural - pauseAt), minPause)
                start = if (natural < wanted) wanted else Math.max(shortest, Math.min(natural, wanted))
                stats.pauseShift += start - natural
            } else start = wanted
        } else start = Math.max(now, first.a + fixedStart)
        startAt = Math.max(now, start)
        readPts = first.pts
        state = 1
        stats.spurts++
    }

    fun render(out: FloatArray, nowIn: Long) {
        val now = nowIn.toDouble()
        val n = out.size
        var i = 0
        var wrote = -1
        while (i < n) {
            val t = now + i
            if (state == 0) {
                while (q.isNotEmpty() && q[0].d == null) q.removeAt(0)
                if (q.isNotEmpty()) {
                    schedule(t)
                    continue
                }
                out.fill(0f, i, n)
                break
            }
            if (state == 1) {
                if (t >= startAt) {
                    state = 2
                    fadeIn = true
                    continue
                }
                val k = Math.min((n - i).toDouble(), Math.ceil(startAt - t)).toInt()
                out.fill(0f, i, i + k)
                i += k
                continue
            }
            if (state == 3) {
                val ready = buffered()
                val marker = q.any { it.d == null }
                val need = if (ptsMode == true) target else fixedStart
                val waited = stallArrival >= 0 && t - stallArrival >= need
                if (ready >= need || marker || waited) {
                    state = 2
                    fadeIn = true
                    continue
                }
                if (t - stallAt > maxStall) {
                    // Nothing more is coming: the reply ended without a marker.
                    state = 0
                    pauseAt = -1.0
                    continue
                }
                out.fill(0f, i, n)
                stats.stalled += (n - i).toLong()
                break
            }
            // Playing.
            val item = q.firstOrNull()
            if (item == null) {
                if (wrote > 0) {
                    val f = Math.min(fade, wrote)
                    for (j in 0 until f) out[wrote - f + j] = (out[wrote - f + j] * ((f - j - 1).toDouble() / f)).toFloat()
                }
                state = 3
                stallAt = t
                stallArrival = -1.0
                stats.underruns++
                continue
            }
            val d = item.d
            if (d == null) {
                q.removeAt(0)
                state = 0
                pauseAt = t
                pausePts = item.pts
                continue
            }
            val at = item.pts + qo
            if (at < readPts) {
                qo = Math.min(d.size.toDouble(), qo + readPts - at).toInt()
                if (qo >= d.size) {
                    q.removeAt(0)
                    qo = 0
                }
                continue
            }
            if (at > readPts) {
                // A gap the sender did not mark: it skipped silent frames.
                val k = Math.min((n - i).toDouble(), at - readPts).toInt()
                out.fill(0f, i, i + k)
                readPts += k
                i += k
                continue
            }
            val k = Math.min(n - i, d.size - qo)
            System.arraycopy(d, qo, out, i, k)
            if (fadeIn) {
                val f = Math.min(fade, k)
                for (j in 0 until f) out[i + j] = (out[i + j] * (j.toDouble() / f)).toFloat()
                fadeIn = false
            }
            qo += k
            readPts += k
            i += k
            wrote = i
            if (qo >= d.size) {
                q.removeAt(0)
                qo = 0
            }
        }
        // About to run dry inside a spurt: fade the tail instead of clicking.
        if (state == 2 && wrote > 0 && q.isEmpty()) {
            val f = Math.min(fade, wrote)
            for (j in 0 until f) out[wrote - f + j] = (out[wrote - f + j] * ((f - j - 1).toDouble() / f)).toFloat()
            fadeIn = true
        }
        if (ptsMode == true && state == 2) trim()
        var energy = 0.0
        for (j in 0 until n) energy += out[j].toDouble() * out[j].toDouble()
        level = Math.sqrt(energy / n)
    }

    /** A backlog far above target inside one spurt: drop the oldest audio. */
    private fun trim() {
        val excess = buffered() - target - maxBacklog
        if (excess <= 0) return
        var drop = excess + maxBacklog
        while (drop > 0 && q.isNotEmpty() && q[0].d != null) {
            val d = q[0].d!!
            val k = Math.min(drop, (d.size - qo).toDouble()).toInt()
            qo += k
            readPts += k
            drop -= k
            stats.trimmed += k.toLong()
            if (qo >= d.size) {
                q.removeAt(0)
                qo = 0
            }
        }
        fadeIn = true
    }

    private companion object {
        /** JavaScript Math.round: halves round toward +∞. */
        fun jsRound(x: Double): Double = Math.floor(x + 0.5)
    }
}
