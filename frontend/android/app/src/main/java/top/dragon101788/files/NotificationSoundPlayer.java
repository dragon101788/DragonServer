package top.dragon101788.files;

import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.os.Handler;
import android.os.Looper;

import java.util.HashMap;
import java.util.Map;

/**
 * 聊天完成 / 提问提示音（Android 原生实现）。
 *
 * 使用 USAGE_NOTIFICATION 音频属性，把声音送到系统「通知」音频流：
 * 跟随系统通知音量而不是媒体音量，也不会抢走音乐播放的音频焦点。
 * 波形与前端 src/chat/notify.ts 保持一致，音量滑杆由前端换算成 0-100 传入，
 * 每个音色只合成一次 PCM 并缓存。
 */
public final class NotificationSoundPlayer {
    private static final int SAMPLE_RATE = 48000;
    /** 与 JS 的 now = currentTime + 0.02 对齐，避免开头爆音。 */
    private static final float START_DELAY = 0.02f;
    private static final float ATTACK = 0.008f;
    private static final float LIMIT_THRESHOLD = 0.85f;
    private static final float LIMIT_CEILING = 0.97f;

    private static final Map<String, float[]> RAW_CACHE = new HashMap<>();
    private static final Handler HANDLER = new Handler(Looper.getMainLooper());
    private static final Object LOCK = new Object();
    private static AudioTrack currentTrack;
    private static Runnable releaseRunnable;

    private NotificationSoundPlayer() {}

    private static final class Note {
        final double frequency;
        final double start;
        final double duration;
        final double peak;

        Note(double frequency, double start, double duration, double peak) {
            this.frequency = frequency;
            this.start = start;
            this.duration = duration;
            this.peak = peak;
        }
    }

    private static final Note[] CHIME = {
            new Note(1046.5, 0.00, 0.42, 0.58),
            new Note(1318.5, 0.17, 0.48, 0.60),
            new Note(1568.0, 0.34, 1.05, 0.64),
    };

    private static final Note[] BELL = {
            new Note(1046.5, 0.00, 1.60, 0.60),
            new Note(880.0, 0.55, 1.15, 0.55),
    };

    private static final Note[] TRIPLE = {
            new Note(784.0, 0.00, 0.42, 0.56),
            new Note(1046.5, 0.20, 0.46, 0.58),
            new Note(1318.5, 0.40, 1.00, 0.62),
    };

    private static final Note[] DEEP = {
            new Note(392.0, 0.00, 1.10, 0.62),
            new Note(587.33, 0.24, 1.00, 0.56),
    };

    private static final Note[] ALERT = {
            new Note(1318.5, 0.00, 0.28, 0.62),
            new Note(1046.5, 0.16, 0.30, 0.62),
            new Note(1318.5, 0.32, 0.32, 0.64),
            new Note(1568.0, 0.50, 1.35, 0.68),
    };

    private static Note[] notesFor(String preset) {
        if ("bell".equals(preset)) return BELL;
        if ("triple".equals(preset)) return TRIPLE;
        if ("deep".equals(preset)) return DEEP;
        if ("alert".equals(preset)) return ALERT;
        return CHIME;
    }

    /** 合成原始浮点波形（未乘应用内音量，音量在播放前统一应用与限幅）。 */
    private static float[] synthesize(String preset) {
        Note[] notes = notesFor(preset);
        double total = START_DELAY;
        for (Note note : notes) {
            total = Math.max(total, START_DELAY + note.start + note.duration);
        }
        total += 0.03;
        float[] samples = new float[(int) Math.ceil(total * SAMPLE_RATE)];
        for (Note note : notes) {
            double start = START_DELAY + note.start;
            addTone(samples, note.frequency, start, note.duration, note.peak, true);
            addTone(samples, note.frequency * 2, start, note.duration * 0.55, note.peak * 0.35, false);
            addTone(samples, note.frequency * 3, start, note.duration * 0.3, note.peak * 0.15, false);
        }
        return samples;
    }

    private static void addTone(
            float[] samples,
            double frequency,
            double start,
            double duration,
            double peak,
            boolean triangle
    ) {
        int startIndex = Math.max(0, (int) Math.round(start * SAMPLE_RATE));
        int endIndex = Math.min(
                samples.length,
                (int) Math.round((start + duration) * SAMPLE_RATE));
        if (endIndex <= startIndex || duration <= 0 || peak <= 0) return;
        final double floor = 0.0001;
        final double decay = Math.max(0.0001, duration - ATTACK);
        for (int i = startIndex; i < endIndex; i++) {
            double t = (i - startIndex) / (double) SAMPLE_RATE;
            double envelope;
            if (t < ATTACK) {
                // 与 Web Audio exponentialRampToValueAtTime 一致：8ms 指数起音。
                envelope = floor * Math.pow(peak / floor, t / ATTACK);
            } else {
                double progress = Math.min(1.0, (t - ATTACK) / decay);
                envelope = peak * Math.pow(floor / peak, progress);
            }
            double phase = 2.0 * Math.PI * frequency * t;
            double wave = triangle
                    ? (2.0 / Math.PI) * Math.asin(Math.sin(phase))
                    : Math.sin(phase);
            samples[i] += (float) (wave * envelope);
        }
    }

    /** 软限幅：小信号原样通过，超过阈值的峰值平滑压到接近满幅，避免削波也避免整段变小声。 */
    private static float limit(float value) {
        float magnitude = Math.abs(value);
        if (magnitude <= LIMIT_THRESHOLD) return value;
        float over = magnitude - LIMIT_THRESHOLD;
        float compressed = LIMIT_THRESHOLD
                + (LIMIT_CEILING - LIMIT_THRESHOLD)
                * (float) Math.tanh(over / (LIMIT_CEILING - LIMIT_THRESHOLD));
        return value < 0 ? -compressed : compressed;
    }

    /** 播放提示音；返回 false 表示本机无法初始化 AudioTrack（前端会回退 Web Audio）。 */
    public static boolean play(String preset, float volume) {
        final String key = preset == null ? "chime" : preset;
        final float[] raw;
        synchronized (RAW_CACHE) {
            float[] cached = RAW_CACHE.get(key);
            if (cached == null) {
                cached = synthesize(key);
                RAW_CACHE.put(key, cached);
            }
            raw = cached;
        }

        float clamped = Math.max(0f, Math.min(100f, volume));
        float gain = clamped / 100f * 1.5f;
        short[] pcm = new short[raw.length];
        if (gain > 0f) {
            for (int i = 0; i < raw.length; i++) {
                float limited = limit(raw[i] * gain);
                int value = Math.round(Math.max(-1f, Math.min(1f, limited)) * 32767f);
                pcm[i] = (short) value;
            }
        }

        synchronized (LOCK) {
            stopLocked();
            if (gain <= 0f) return true;
            try {
                AudioAttributes attributes = new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build();
                AudioFormat format = new AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(SAMPLE_RATE)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build();
                int minBuffer = AudioTrack.getMinBufferSize(
                        SAMPLE_RATE,
                        AudioFormat.CHANNEL_OUT_MONO,
                        AudioFormat.ENCODING_PCM_16BIT);
                int bufferSize = Math.max(pcm.length * 2, Math.max(0, minBuffer));
                AudioTrack track = new AudioTrack.Builder()
                        .setAudioAttributes(attributes)
                        .setAudioFormat(format)
                        .setBufferSizeInBytes(bufferSize)
                        .setTransferMode(AudioTrack.MODE_STATIC)
                        .build();
                if (track.getState() != AudioTrack.STATE_INITIALIZED) {
                    track.release();
                    return false;
                }
                int written = track.write(pcm, 0, pcm.length);
                if (written <= 0) {
                    track.release();
                    return false;
                }
                track.play();
                currentTrack = track;
                final AudioTrack playing = track;
                long durationMs = (long) Math.ceil(pcm.length * 1000.0 / SAMPLE_RATE) + 250;
                releaseRunnable = () -> {
                    synchronized (LOCK) {
                        if (currentTrack == playing) {
                            try {
                                playing.stop();
                            } catch (Exception ignored) {
                                // 已停止时忽略
                            }
                            try {
                                playing.release();
                            } catch (Exception ignored) {
                                // 已释放时忽略
                            }
                            currentTrack = null;
                            releaseRunnable = null;
                        }
                    }
                };
                HANDLER.postDelayed(releaseRunnable, durationMs);
                return true;
            } catch (Exception ignored) {
                return false;
            }
        }
    }

    private static void stopLocked() {
        if (releaseRunnable != null) {
            HANDLER.removeCallbacks(releaseRunnable);
            releaseRunnable = null;
        }
        if (currentTrack != null) {
            try {
                if (currentTrack.getPlayState() == AudioTrack.PLAYSTATE_PLAYING) {
                    currentTrack.stop();
                }
            } catch (Exception ignored) {
                // 已停止时忽略
            }
            try {
                currentTrack.release();
            } catch (Exception ignored) {
                // 已释放时忽略
            }
            currentTrack = null;
        }
    }

    public static void stop() {
        synchronized (LOCK) {
            stopLocked();
        }
    }
}
