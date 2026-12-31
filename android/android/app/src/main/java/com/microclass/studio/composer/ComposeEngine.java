package com.microclass.studio.composer;

import com.arthenica.ffmpegkit.FFmpegKit;
import com.arthenica.ffmpegkit.FFmpegKitConfig;
import com.arthenica.ffmpegkit.FFmpegSession;
import com.arthenica.ffmpegkit.FFprobeKit;
import com.arthenica.ffmpegkit.FFprobeSession;
import com.arthenica.ffmpegkit.ReturnCode;
import com.arthenica.ffmpegkit.Statistics;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 手机本地微课合成引擎：参数与 server/synth.js 完全一致，保证本地与云端成片行为相同。
 * 流程：探测 -> 自适应去停顿 -> 课件背景(按翻页计划) -> chromakey 抠绿幕+去头顶壁画 -> 画中画合成 -> H.264/AAC MP4。
 */
public class ComposeEngine {

    public interface Progress {
        void on(int percent, String stage);
    }

    public static class Result {
        public String output;
        public double duration;
        public String log;
    }

    private final StringBuilder log = new StringBuilder();
    private Progress progress;
    private String stage = "准备中";
    private double totalDur = 0;

    private void log(String s) {
        log.append(s).append('\n');
    }

    private void stage(String s) {
        this.stage = s;
        log(s);
        if (progress != null) progress.on(-1, s);
    }

    /** 静态同步执行（供预览代理等独立调用） */
    public static boolean runStatic(String... args) {
        FFmpegSession s = FFmpegKit.executeWithArguments(args);
        return ReturnCode.isSuccess(s.getReturnCode());
    }

    /** 带进度的静态执行（供预览代理），onPct 为 0~99 的百分比，失败日志写入 failLog[0] */
    public static boolean runStaticWithProgress(String[] args, double duration,
                                                java.util.function.Consumer<Integer> onPct, String[] failLog) {
        final boolean[] done = {false};
        final boolean[] success = {false};
        final Object lock = new Object();
        FFmpegSession session = FFmpegKit.executeWithArgumentsAsync(args,
                s -> {
                    synchronized (lock) {
                        success[0] = ReturnCode.isSuccess(s.getReturnCode());
                        done[0] = true;
                        lock.notifyAll();
                    }
                },
                l -> {},
                st -> {
                    if (st != null && duration > 0 && onPct != null) {
                        double sec = st.getTime() / 1e6;
                        int pct = (int) Math.min(99, Math.max(1, sec / duration * 100));
                        onPct.accept(pct);
                    }
                });
        long wait = 0;
        synchronized (lock) {
            while (!done[0] && wait < 20 * 60 * 1000L) {
                try { lock.wait(1000); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); break; }
                wait += 1000;
            }
        }
        if (!done[0]) {
            session.cancel();
            if (failLog != null) failLog[0] = "预览转码超时（超过 20 分钟）";
            return false;
        }
        if (!success[0] && failLog != null) failLog[0] = tail(session.getAllLogsAsString(), 500);
        return success[0];
    }

    /** 同步执行一条 ffmpeg 命令，返回是否成功；日志进 this.log */
    private boolean run(String... args) {
        FFmpegSession s = FFmpegKit.executeWithArguments(args);
        ReturnCode rc = s.getReturnCode();
        if (!ReturnCode.isSuccess(rc)) {
            String out = s.getAllLogsAsString();
            log("FFMPEG FAIL " + String.join(" ", args) + "\n" + (out == null ? "" : out.substring(0, Math.min(1200, out.length()))));
            return false;
        }
        return true;
    }

    /** 执行并捕获 stderr（volumedetect / silencedetect 需要读日志） */
    private String runCapture(String... args) {
        FFmpegSession s = FFmpegKit.executeWithArguments(args);
        String logs = s.getAllLogsAsString();
        return logs == null ? "" : logs;
    }

    private String probeJson(String file) {
        FFprobeSession s = FFprobeKit.executeWithArguments(new String[]{
                "-v", "error", "-show_entries",
                "format=duration:stream=index,codec_type,codec_name,width,height",
                "-of", "json", file});
        return s.getOutput() == null ? "{}" : s.getOutput();
    }

    private static double num(JSONObject o, String k, double def) {
        try { return o.optDouble(k, def); } catch (Exception e) { return def; }
    }
    private static int even(double n) { return (int) Math.round(n / 2.0) * 2; }
    private static String extOf(String name) {
        if (name == null) return ".mp4";
        int i = name.lastIndexOf('.');
        return i >= 0 ? name.substring(i).toLowerCase() : ".mp4";
    }
    private static String esc(String s) { return s.replace("'", "'\\''"); }

    /** 探测媒体信息：时长/宽/高/有无音轨 */
    public static JSONObject probe(String file) throws Exception {
        String out = new ComposeEngine().probeJson(file);
        JSONObject root = new JSONObject(out);
        JSONObject res = new JSONObject();
        JSONObject fmt = root.optJSONObject("format");
        res.put("duration", fmt != null ? fmt.optDouble("duration", 0) : 0);
        JSONArray streams = root.optJSONArray("streams");
        int w = 0, h = 0;
        boolean audio = false;
        String codec = "";
        if (streams != null) {
            for (int i = 0; i < streams.length(); i++) {
                JSONObject st = streams.getJSONObject(i);
                String type = st.optString("codec_type", "");
                if ("video".equals(type)) {
                    if (w == 0) { w = st.optInt("width", 0); h = st.optInt("height", 0); codec = st.optString("codec_name", ""); }
                } else if ("audio".equals(type)) audio = true;
            }
        }
        res.put("width", w); res.put("height", h);
        res.put("hasAudio", audio); res.put("codec", codec);
        return res;
    }

    public static String ffmpegVersion() {
        try { return FFmpegKitConfig.getFFmpegVersion(); } catch (Throwable t) { return "unknown"; }
    }

    /** 主入口：dir 为工作目录，options 与 cloudComposeOptions() 结构一致 */
    public Result compose(String dir, JSONObject opts, List<String> teacherPaths, List<String> slidePaths, Progress cb) throws Exception {
        this.progress = cb;
        if (teacherPaths == null || teacherPaths.isEmpty()) throw new Exception("缺少老师视频");
        if (slidePaths == null || slidePaths.isEmpty()) throw new Exception("缺少课件素材");
        String teacherSrc = teacherPaths.get(0);

        stage("分析素材…");
        JSONObject info = new JSONObject(probeJson(teacherSrc));
        double duration = num(info.optJSONObject("format"), "duration", 0);
        int tW = 1280, tH = 720;
        boolean teacherHasAudio = false;
        JSONArray streams = info.optJSONArray("streams");
        if (streams != null) for (int i = 0; i < streams.length(); i++) {
            JSONObject st = streams.getJSONObject(i);
            String ct = st.optString("codec_type");
            if ("video".equals(ct) && tW == 1280 && tH == 720) { tW = st.optInt("width", 1280); tH = st.optInt("height", 720); }
            if ("audio".equals(ct)) teacherHasAudio = true;
        }
        log("老师视频：" + tW + "x" + tH + "，" + String.format("%.1f", duration) + "s");

        // ---- 时间轴：原生路径固定保留完整老师视频 ----
        // 预览以老师视频为唯一时钟，课件按 teacherDuration/slidesDuration 线性映射。
        // 去停顿会非线性压缩老师时间轴，与线性映射的课件必然错位（声音/画面/翻页不同步
        // 的根因之一），因此本机合成不做二次裁剪，保证预览与成片时间轴 100% 一致。
        String teacher = teacherSrc;
        double teacherDur = duration;
        if (teacherDur <= 0) throw new Exception("无法读取老师视频时长");
        totalDur = teacherDur;
        log("时间轴：保留完整老师视频 " + String.format("%.1f", teacherDur) + "s（与预览同源）");

        int W = (int) Math.max(320, even(num(opts, "width", 1280)));
        int H = (int) Math.max(240, even(num(opts, "height", 720)));
        boolean videoSlides = isVideoName(extOf(slidePaths.get(0)));
        double slidesDur = 0;
        if (videoSlides) {
            JSONObject si = new JSONObject(probeJson(slidePaths.get(0)));
            slidesDur = num(si.optJSONObject("format"), "duration", 0);
            if (slidesDur <= 0) { videoSlides = false; log("课件视频时长未知，回退静态抽帧"); }
        }

        // ---- 头像取景 + 抠绿幕 + 画中画（共用几何） ----
        double pct = Math.min(0.48, Math.max(0.1, num(opts, "avatarSizePct", 24) / 100.0));
        int size = Math.max(96, even(W * pct / 2) * 2);
        double margin = num(opts, "avatarMargin", 0.028);
        double ax = Math.max(0, Math.min(1, num(opts, "avatarX", 1 - pct - margin / W)));
        double ay = Math.max(0, Math.min(1, num(opts, "avatarY", 1 - pct - margin / H * ((double) W / H))));
        int ox = even(ax * W), oy = even(ay * H);

        JSONArray key = opts.optJSONArray("chromaKeyRgb");
        int kr = key != null ? key.optInt(0, 0) : 0, kg = key != null ? key.optInt(1, 177) : 177, kb = key != null ? key.optInt(2, 64) : 64;
        kr = clamp(kr); kg = clamp(kg); kb = clamp(kb);
        String hex = String.format("0x%02X%02X%02X", kr, kg, kb);
        // ffmpeg chromakey 的 similarity 是 YUV 色度距离阈值：绿幕越浅（饱和度越低），
        // 越必须收紧，否则肤色/浅色衣服会被误判成背景、白衬衫和脸啃出破洞。
        // 按检测到的绿幕饱和度自适应：纯绿 (0,177,64)≈0.114（与旧值一致），浅青绿幕 (75,158,110)≈0.065。
        double sat = Math.max(0, (kg - Math.max(kr, kb)) / 255.0);
        double baseSim = 0.03 + sat * 0.20;
        double strengthFactor = 0.6 + (num(opts, "chromaStrength", 45) / 100.0) * 0.8;
        double similarity = Math.max(0.02, Math.min(0.18, baseSim * strengthFactor));
        double blend = 0.008 + (num(opts, "chromaSoftness", 35) / 100.0) * 0.032;
        String cropMode = opts.optString("avatarCrop", "upper");
        double topTrim = Math.max(0, Math.min(0.55, num(opts, "avatarTopTrim", 0)));
        // 横竖屏自适应取景：围绕检测到的人像包围盒取景，横屏(偏左/偏右)/竖屏都能完整框住上半身。
        // 与前端 teacherCropRect、电脑测试台 adaptiveCrop、云端 synth.js 共用同一套几何。
        org.json.JSONObject sub = opts.optJSONObject("subjectBox");
        double shortSide = Math.min(tW, tH);
        double scx = sub != null ? clampRange(num(sub, "cx", 0.5), 0.12, 0.88) : 0.5;
        double subW = sub != null ? num(sub, "w", 1) * tW : tW;
        double subH = sub != null ? num(sub, "h", 1) * tH : tH * Math.max(0.25, 1 - topTrim);
        double subTop = sub != null ? num(sub, "y", 0) * tH : tH * topTrim;
        double side;
        if ("head".equals(cropMode)) side = Math.min(shortSide, Math.max(subW * 1.05, subH * 0.42));
        else if ("full".equals(cropMode)) side = Math.min(shortSide, Math.max(subW, subH) * 1.08);
        else side = Math.min(shortSide, Math.max(subW * 1.18, subH * 0.62));
        side = Math.max(shortSide * 0.28, Math.min(shortSide, side));
        double cw = side, ch = side;
        double cx = clampRange(scx * tW - side / 2, 0, tW - side);
        double cy = "full".equals(cropMode)
                ? clampRange((sub != null ? subTop + subH / 2 : tH / 2) - side / 2, 0, tH - side)
                : (sub != null ? clampRange(subTop - side * 0.005, 0, tH - side) : clampRange(topTrim * tH, 0, tH - side));
        String cropExpr = Math.max(2, even(cw)) + ":" + Math.max(2, even(ch)) + ":" + Math.max(0, even(cx)) + ":" + Math.max(0, even(cy));
        double headClean = Math.max(0, Math.min(0.35, num(opts, "avatarHeadClean", 0)));
        int cleanH = headClean > 0 ? Math.max(2, even(size * headClean / 2.0)) : 0;
        boolean chromaOn = !opts.has("chromaEnabled") || opts.optBoolean("chromaEnabled", true);
        String cleanFilter = (chromaOn && cleanH >= 2 && cleanH < size)
                ? ",crop=iw:ih-" + cleanH + ":0:" + cleanH + ",pad=iw:ih+" + cleanH + ":0:" + cleanH + ":color=0x00000000"
                : "";
        stage("抠绿幕与画中画合成…");
        String avFilter = "[1:v]crop=" + cropExpr + ",scale=" + size + ":" + size +
                (chromaOn ? ",format=rgba,chromakey=" + hex + ":" + String.format("%.3f", similarity) + ":" + String.format("%.3f", blend)
                        + ",despill=green:mix=0.7" + cleanFilter + ",format=yuva420p" : "") + "[av]";
        String avFilterPlain = "[1:v]crop=" + cropExpr + ",scale=" + size + ":" + size + "[av]";
        String out = new File(dir, "result.mp4").getAbsolutePath();
        String maskVf = maskFilter(opts, W, H);
        String[] q = qualityParams(opts.optString("quality", "standard"));
        String ln = loudnessFilter(opts);
        // 音频响度归一化：只有老师视频有音轨时才插入滤镜链，避免无音轨素材报错
        String audioBranch = (teacherHasAudio && !ln.isEmpty()) ? ";[1:a]" + ln + "[anorm]" : "";
        String audioMap = (teacherHasAudio && !ln.isEmpty()) ? "[anorm]" : "1:a?";
        if (!ln.isEmpty()) log("音频响度归一化：" + ln + "（目标 -16 LUFS）");
        log("画质档位：" + opts.optString("quality", "standard") + "（libx264 -preset " + q[0] + " -crf " + q[1] + "）");

        if (videoSlides) {
            // 动态课件背景：setpts 把课件视频线性拉伸到老师时长，与前端 mappedSlideTime 严格互逆。
            // 课件翻页、动画、录屏小窗与老师口型、声音共用同一时钟，不再抽静态帧定格。
            double rate = teacherDur / slidesDur;
            String bgFilter = "scale=" + W + ":" + H + ":force_original_aspect_ratio=decrease,pad=" + W + ":" + H
                    + ":(ow-iw)/2:(oh-ih)/2:color=white,setpts=" + String.format("%.6f", rate) + "*PTS"
                    + maskVf + ",fps=25,format=yuv420p[bg]";
            String fc = "[0:v]" + bgFilter + ";" + avFilter
                    + ";[bg][av]overlay=x=" + ox + ":y=" + oy + ":shortest=1:eval=init,format=yuv420p[out]" + audioBranch;
            String[] common = {"-hide_banner", "-y", "-i", slidePaths.get(0), "-i", teacher};
            String[] tailArgs = {"-map", "[out]", "-map", audioMap,
                    "-c:v", "libx264", "-preset", q[0], "-crf", q[1], "-pix_fmt", "yuv420p",
                    "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "-shortest",
                    "-t", String.format("%.3f", teacherDur), out};
            if (!concatRun(common, "-filter_complex", fc, tailArgs, true)) {
                log("抠图滤镜降级为不抠图画中画");
                String fc2 = "[0:v]" + bgFilter + ";" + avFilterPlain
                        + ";[bg][av]overlay=x=" + ox + ":y=" + oy + ":shortest=1:eval=init,format=yuv420p[out]" + audioBranch;
                if (!concatRun(common, "-filter_complex", fc2, tailArgs, false)) {
                    throw new Exception("合成失败：" + tail(log.toString(), 300));
                }
            }
        } else {
            JSONObject bgRes = buildBackground(dir, slidePaths, opts, teacherDur);
            String bg = bgRes.getString("bg");
            String fc = avFilter + ";[0:v][av]overlay=x=" + ox + ":y=" + oy + ":shortest=1:eval=init,format=yuv420p[out]" + audioBranch;
            String[] common = {"-hide_banner", "-y", "-i", bg, "-i", teacher};
            String[] tailArgs = {"-map", "[out]", "-map", audioMap,
                    "-c:v", "libx264", "-preset", q[0], "-crf", q[1], "-pix_fmt", "yuv420p",
                    "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "-shortest", out};
            if (!concatRun(common, "-filter_complex", fc, tailArgs, true)) {
                log("抠图滤镜降级为不抠图画中画");
                String fc2 = avFilterPlain + ";[0:v][av]overlay=x=" + ox + ":y=" + oy + ":shortest=1:eval=init,format=yuv420p[out]" + audioBranch;
                if (!concatRun(common, "-filter_complex", fc2, tailArgs, false)) {
                    throw new Exception("合成失败：" + tail(log.toString(), 300));
                }
            }
        }
        File f = new File(out);
        if (!f.exists() || f.length() < 1024) throw new Exception("合成结果为空");
        Result r = new Result();
        r.output = out;
        r.duration = teacherDur;
        r.log = log.toString();
        if (progress != null) progress.on(100, "完成");
        return r;
    }

    private static String[] concatArgs(String[] a, String[] b, String[] c, String[] d) {
        String[] r = new String[a.length + b.length + c.length + d.length];
        System.arraycopy(a, 0, r, 0, a.length);
        System.arraycopy(b, 0, r, a.length, b.length);
        System.arraycopy(c, 0, r, a.length + b.length, c.length);
        System.arraycopy(d, 0, r, a.length + b.length + c.length, d.length);
        return r;
    }

    private boolean concatRun(String[] head, String flag, String filter, String[] tail, boolean withProgress) {
        String[] args = concatArgs(head, new String[]{flag, filter}, tail, new String[0]);
        return withProgress ? runWithProgress(args) : run(args);
    }

    private static int clamp(int v) { return Math.max(0, Math.min(255, v)); }
    private static double clampRange(double v, double lo, double hi) { return Math.max(lo, Math.min(hi, v)); }
    private static String tail(String s, int n) { return s.length() <= n ? s : s.substring(s.length() - n); }

    /** 画质档位：与 server/synth.js qualityParams 一致 */
    private static String[] qualityParams(String q) {
        if ("ultra".equals(q)) return new String[]{"medium", "14"};
        if ("high".equals(q)) return new String[]{"fast", "17"};
        return new String[]{"veryfast", "20"};
    }

    /** 音频响度归一化滤镜（EBU R128，目标 -16 LUFS），默认开启；loudnorm=false 关闭 */
    private static String loudnessFilter(JSONObject opts) {
        if (opts.has("loudnorm") && !opts.optBoolean("loudnorm", true)) return "";
        double target = num(opts, "loudnormTarget", -16);
        target = Math.max(-24, Math.min(-12, target));
        return String.format("loudnorm=I=%.0f:TP=-1.5:LRA=11:linear=true", target);
    }

    /** 带进度回调的 ffmpeg 执行（用 StatisticsCallback 拿 out_time_ms） */
    private boolean runWithProgress(String... args) {
        final boolean[] done = {false};
        final boolean[] success = {false};
        final Object lock = new Object();
        com.arthenica.ffmpegkit.FFmpegSession session = FFmpegKit.executeWithArgumentsAsync(args,
                s -> {
                    synchronized (lock) {
                        success[0] = ReturnCode.isSuccess(s.getReturnCode());
                        done[0] = true;
                        lock.notifyAll();
                    }
                },
                l -> {},
                st -> {
                    if (totalDur > 0 && st != null && progress != null) {
                        double sec = st.getTime() / 1e6;
                        int pct = (int) Math.min(99, Math.max(30, sec / totalDur * 100));
                        progress.on(pct, stage + " " + pct + "%");
                    }
                });
        long wait = 0;
        synchronized (lock) {
            while (!done[0] && wait < 45 * 60 * 1000L) {
                try { lock.wait(1000); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); break; }
                wait += 1000;
            }
        }
        if (!done[0]) { session.cancel(); throw new RuntimeException("合成超时（超过 45 分钟）"); }
        if (!success[0]) log("FFMPEG FAIL " + String.join(" ", args) + "\n" + tail(session.getAllLogsAsString(), 1200));
        return success[0];
    }

    /* ---------- 去停顿（与 synth.js 一致）---------- */
    private double autoNoiseDb(String file) {
        String logs = runCapture("-hide_banner", "-i", file, "-af", "volumedetect", "-f", "null", "-");
        Matcher m = Pattern.compile("mean_volume:\\s*(-?[\\d.]+)\\s*dB").matcher(logs);
        if (!m.find()) return -42;
        double mean = Double.parseDouble(m.group(1));
        return Math.max(-65, Math.min(-22, mean - 12));
    }

    private List<double[]> detectSilence(String file, double noiseDb, double minDur, double duration) {
        String logs = runCapture("-hide_banner", "-i", file, "-af",
                "silencedetect=noise=" + String.format("%.1f", noiseDb) + "dB:d=" + String.format("%.2f", minDur),
                "-f", "null", "-");
        List<Double> starts = new ArrayList<>(), ends = new ArrayList<>();
        Matcher m = Pattern.compile("silence_start:\\s*([\\d.]+)").matcher(logs);
        while (m.find()) starts.add(Double.parseDouble(m.group(1)));
        m = Pattern.compile("silence_end:\\s*([\\d.]+)").matcher(logs);
        while (m.find()) ends.add(Double.parseDouble(m.group(1)));
        List<double[]> cuts = new ArrayList<>();
        for (int i = 0; i < starts.size(); i++) {
            double s = Math.max(0, starts.get(i) + 0.12);
            double e = i < ends.size() ? Math.max(s, ends.get(i) - 0.12) : duration;
            if (e - s > 0.18) cuts.add(new double[]{s, e});
        }
        return cuts;
    }

    private String buildTrimmedTeacher(String src, String dir, JSONObject opts, double duration) throws Exception {
        boolean trim = opts.optBoolean("trimSilence", false);
        if (!trim) { log("去停顿：未开启"); return src; }
        double noiseDb = autoNoiseDb(src);
        double minDur = Math.max(0.5, num(opts, "minSilence", 0.8));
        double maxTrimRatio = Math.min(0.5, Math.max(0.05, num(opts, "maxTrimRatio", 0.25)));
        List<double[]> cuts = detectSilence(src, noiseDb, minDur, duration);
        if (cuts.isEmpty()) { log("去停顿：未检测到可裁剪停顿"); return src; }
        List<double[]> keeps = new ArrayList<>();
        double last = 0;
        for (double[] c : cuts) { if (c[0] - last > 0.2) keeps.add(new double[]{last, c[0]}); last = c[1]; }
        if (duration - last > 0.2) keeps.add(new double[]{last, duration});
        double kept = 0; for (double[] k : keeps) kept += k[1] - k[0];
        if (kept < duration * (1 - maxTrimRatio)) {
            log("去停顿：拟剪掉过多，超过上限，保留完整讲解");
            return src;
        }
        StringBuilder list = new StringBuilder();
        for (double[] k : keeps) list.append("file '").append(esc(src)).append("'\ninpoint ")
                .append(String.format("%.3f", k[0])).append("\noutpoint ").append(String.format("%.3f", k[1])).append("\n");
        String listPath = new File(dir, "cuts.txt").getAbsolutePath();
        writeUtf8(listPath, list.toString());
        String dst = new File(dir, "teacher_trim.mp4").getAbsolutePath();
        stage("去掉讲解停顿…");
        if (!run("-hide_banner", "-y", "-f", "concat", "-safe", "0", "-i", listPath,
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", dst)) {
            log("去停顿失败，改用完整老师视频");
            return src;
        }
        log(String.format("去停顿：%.1fs -> %.1fs", duration, kept));
        return dst;
    }

    /** 课件录屏自带老师小窗的分段遮挡：预览与导出共用同一组归一化坐标及每页底色 */
    private static String maskFilter(JSONObject opts, int W, int H) throws Exception {
        JSONObject mask = opts.optJSONObject("slideMask");
        if (mask == null || num(mask, "w", 0) <= 0) return "";
        String defColor = maskColor(mask.optString("color", "#ffffff"));
        StringBuilder sb = new StringBuilder();
        JSONArray mp = mask.optJSONArray("pages");
        if (mp != null && mp.length() > 0) {
            for (int i = 0; i < mp.length(); i++) {
                JSONObject p = mp.getJSONObject(i);
                if (num(p, "w", 0) <= 0 || num(p, "h", 0) <= 0) continue;
                double st = Math.max(0, num(p, "start", 0));
                double en = Math.max(st + 0.01, num(p, "end", st + 0.01));
                String col = maskColor(p.optString("color", defColor));
                sb.append(",drawbox=x=").append(even(num(p, "x", 0) * W))
                        .append(":y=").append(even(num(p, "y", 0) * H))
                        .append(":w=").append(even(num(p, "w", 0) * W))
                        .append(":h=").append(even(num(p, "h", 0) * H))
                        .append(":color=").append(col)
                        .append(":t=fill:enable='between(t,").append(String.format("%.3f", st)).append(",")
                        .append(String.format("%.3f", en)).append(")'");
            }
            return sb.toString();
        }
        return ",drawbox=x=" + even(num(mask, "x", 0) * W) + ":y=" + even(num(mask, "y", 0) * H)
                + ":w=" + even(num(mask, "w", 0) * W) + ":h=" + even(num(mask, "h", 0) * H)
                + ":color=" + defColor + ":t=fill";
    }

    private static String maskColor(String s) {
        String c = String.valueOf(s == null ? "#ffffff" : s).replace("#", "").replaceAll("[^0-9a-fA-F]", "");
        if (c.length() > 6) c = c.substring(0, 6);
        while (c.length() < 6) c += "F";
        return "0x" + c.toUpperCase();
    }

    /* ---------- 课件背景（图片课件：静态拼接 + 分段遮挡）---------- */
    private JSONObject buildBackground(String dir, List<String> slides, JSONObject opts, double teacherDur) throws Exception {
        String first = slides.get(0);
        boolean isVideo = isVideoName(first);
        JSONArray plan = opts.optJSONArray("pagePlan");
        List<double[]> pages = new ArrayList<>(); // {start,end}
        List<Integer> idxs = new ArrayList<>();
        if (plan != null && plan.length() > 0) {
            for (int i = 0; i < plan.length(); i++) {
                JSONObject p = plan.getJSONObject(i);
                pages.add(new double[]{Math.max(0, num(p, "start", 0)), num(p, "end", teacherDur)});
                idxs.add(p.optInt("slideIndex", i));
            }
        } else {
            pages.add(new double[]{0, teacherDur});
            idxs.add(0);
        }
        int W = (int) Math.max(320, even(num(opts, "width", 1280)));
        int H = (int) Math.max(240, even(num(opts, "height", 720)));
        List<String> pageImgs = new ArrayList<>();
        stage("抽取课件页面…");
        if (isVideo) {
            for (int i = 0; i < pages.size(); i++) {
                String img = new File(dir, String.format("page_%03d.jpg", i)).getAbsolutePath();
                double t = Math.max(0, pages.get(i)[0]);
                run("-hide_banner", "-y", "-ss", String.format("%.3f", t), "-i", first, "-frames:v", "1", "-q:v", "2", img);
                if (new File(img).exists()) pageImgs.add(img);
            }
        } else {
            for (int i = 0; i < slides.size(); i++) {
                String img = new File(dir, String.format("page_%03d.jpg", i)).getAbsolutePath();
                run("-hide_banner", "-y", "-i", slides.get(i), "-vf",
                        "scale=" + W + ":" + H + ":force_original_aspect_ratio=decrease,pad=" + W + ":" + H + ":(ow-iw)/2:(oh-ih)/2:color=white",
                        "-frames:v", "1", "-q:v", "2", img);
                if (new File(img).exists()) pageImgs.add(img);
            }
        }
        if (pageImgs.isEmpty()) throw new Exception("课件素材无法解析");
        StringBuilder concat = new StringBuilder();
        double total = 0;
        for (int i = 0; i < pages.size(); i++) {
            String f = isVideo ? (i < pageImgs.size() ? pageImgs.get(i) : pageImgs.get(0))
                    : pageImgs.get(Math.min(idxs.get(i), pageImgs.size() - 1));
            double dur = Math.max(0.2, Math.min(teacherDur, pages.get(i)[1]) - pages.get(i)[0]);
            if (dur <= 0) dur = 0.2;
            concat.append("file '").append(esc(f)).append("'\nduration ").append(String.format("%.3f", dur)).append("\n");
            total += dur;
        }
        concat.append("file '").append(esc(isVideo ? pageImgs.get(0) : pageImgs.get(Math.min(idxs.get(0), pageImgs.size() - 1)))).append("'\n");
        String listPath = new File(dir, "slides.txt").getAbsolutePath();
        writeUtf8(listPath, concat.toString());

        // 课件录屏自带老师小窗：按时间段分段遮挡（与动态课件路径共用同一滤镜）
        String maskVf = maskFilter(opts, W, H);
        String bg = new File(dir, "bg.mp4").getAbsolutePath();
        stage("生成课件背景…" + (maskVf.isEmpty() ? "" : "（分段遮挡课件自带老师人像）"));
        if (!run("-hide_banner", "-y", "-f", "concat", "-safe", "0", "-i", listPath,
                "-vf", "scale=" + W + ":" + H + ":force_original_aspect_ratio=decrease,pad=" + W + ":" + H
                        + ":(ow-iw)/2:(oh-ih)/2:color=white" + maskVf + ",fps=25,format=yuv420p",
                "-t", String.format("%.3f", total), "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
                "-pix_fmt", "yuv420p", bg)) {
            throw new Exception("课件背景生成失败：" + tail(log.toString(), 300));
        }
        JSONObject r = new JSONObject();
        r.put("bg", bg); r.put("width", W); r.put("height", H);
        return r;
    }

    private static boolean isVideoName(String name) {
        String e = extOf(name);
        return e.equals(".mp4") || e.equals(".mov") || e.equals(".webm") || e.equals(".mkv") || e.equals(".m4v") || e.equals(".3gp");
    }

    private static void writeUtf8(String path, String s) throws Exception {
        java.io.FileOutputStream fo = new java.io.FileOutputStream(path);
        try { fo.write(s.getBytes("UTF-8")); } finally { fo.close(); }
    }
}
