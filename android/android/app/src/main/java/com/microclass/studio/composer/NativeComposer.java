package com.microclass.studio.composer;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;

/** 微课工坊原生合成插件：系统选文件 + 本地 ffmpeg 合成 + 进度回调 + 成片入库 */
@CapacitorPlugin(name = "NativeComposer")
public class NativeComposer extends Plugin {
    private static final String TAG = "NativeComposer";

    /** 返回引擎信息，前端据此判断是否走原生合成；同时回传上次崩溃日志与原生库自检结果 */
    @PluginMethod
    public void engineInfo(PluginCall call) {
        JSObject r = new JSObject();
        String nativeErr = safeNativeCheck();
        r.put("available", nativeErr == null);
        r.put("ffmpeg", ComposeEngine.ffmpegVersion());
        if (nativeErr != null) r.put("nativeError", nativeErr);
        String crash = com.microclass.studio.MCApplication.consumeCrash(getContext());
        if (crash != null) r.put("crash", crash);
        call.resolve(r);
    }

    /** 受控检测 ffmpeg 原生库能否加载；任何 Throwable（含 UnsatisfiedLinkError）都转成字符串，不崩进程 */
    private static String nativeErrCache = null;
    private static boolean nativeChecked = false;
    private static synchronized String safeNativeCheck() {
        if (nativeChecked) return nativeErrCache;
        nativeChecked = true;
        try {
            // 真正跑一次 -version，触发 avcodec/avfilter/avformat 等全部 so 加载，
            // 若缺库或不兼容会以 UnsatisfiedLinkError 形式在此被捕获，而不是等选完视频才崩
            com.arthenica.ffmpegkit.FFmpegSession s =
                    com.arthenica.ffmpegkit.FFmpegKit.executeWithArguments(new String[]{"-version"});
            if (s == null || !com.arthenica.ffmpegkit.ReturnCode.isSuccess(s.getReturnCode())) {
                nativeErrCache = "ffmpeg 自检命令未成功";
            }
        } catch (Throwable t) {
            nativeErrCache = t.getClass().getSimpleName() + ": " + t.getMessage();
            Log.e(TAG, "ffmpeg native check failed", t);
        }
        return nativeErrCache;
    }

    /** 打开系统文件选择器：kind = teacher | slides | image，multiple 决定多选 */
    @PluginMethod
    public void pickMedia(PluginCall call) {
        try {
            String kind = call.getString("kind", "slides");
            boolean multiple = call.getBoolean("multiple", false);
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                    | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            if ("teacher".equals(kind)) {
                intent.setType("video/*");
            } else if ("image".equals(kind)) {
                intent.setType("image/*");
            } else {
                intent.setType("*/*");
                String[] mime = {"video/*", "image/*"};
                intent.putExtra(Intent.EXTRA_MIME_TYPES, mime);
            }
            if (multiple) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            startActivityForResult(call, intent, "onPickResult");
        } catch (Throwable t) {
            Log.e(TAG, "pickMedia failed", t);
            call.reject("打开文件选择器失败：" + t.getMessage());
        }
    }

    @ActivityCallback
    private void onPickResult(PluginCall call, androidx.activity.result.ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (data == null) { call.reject("未选择文件"); return; }
        ContentResolver cr = getContext().getContentResolver();
        List<Uri> uris = new ArrayList<>();
        if (data.getClipData() != null) {
            for (int i = 0; i < data.getClipData().getItemCount(); i++) {
                uris.add(data.getClipData().getItemAt(i).getUri());
            }
        } else if (data.getData() != null) {
            uris.add(data.getData());
        }
        if (uris.isEmpty()) { call.reject("未选择文件"); return; }
        JSArray arr = new JSArray();
        for (Uri u : uris) {
            try {
                cr.takePersistableUriPermission(u, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } catch (Exception ignored) {}
            JSObject item = new JSObject();
            item.put("uri", u.toString());
            item.put("name", displayName(cr, u));
            item.put("size", fileSize(cr, u));
            arr.put(item);
        }
        JSObject r = new JSObject();
        r.put("files", arr);
        call.resolve(r);
    }

    /** 探测单个文件（时长/分辨率/编码），供上传后展示与识别 HEVC */
    @PluginMethod
    public void probe(PluginCall call) {
        String uri = call.getString("uri");
        if (uri == null) { call.reject("缺少 uri"); return; }
        new Thread(() -> {
            File tmp = null;
            try {
                tmp = copyToWork(Uri.parse(uri), "probe");
                JSONObject info = ComposeEngine.probe(tmp.getAbsolutePath());
                call.resolve(new JSObject().put("duration", info.optDouble("duration", 0))
                        .put("width", info.optInt("width", 0))
                        .put("height", info.optInt("height", 0))
                        .put("hasAudio", info.optBoolean("hasAudio", false))
                        .put("codec", info.optString("codec", "")));
            } catch (Throwable e) {
                call.reject("无法读取视频：" + e.getMessage());
            } finally {
                if (tmp != null) tmp.delete();
            }
        }, "mc-probe").start();
    }

    /** 生成 H.264 预览代理：WebView 解不了 HEVC，用它供画布预览/拖动/抠图调参；合成仍用原片 */
    @PluginMethod
    public void preparePreview(PluginCall call) {
        String uri = call.getString("uri");
        String kind = call.getString("kind", "teacher");
        if (uri == null) { call.reject("缺少 uri"); return; }
        new Thread(() -> {
            File work = null;
            try {
                work = new File(getContext().getFilesDir(), "preview_" + System.currentTimeMillis());
                if (!work.mkdirs()) throw new Exception("无法创建预览目录");
                String ext = extOf(displayName(getContext().getContentResolver(), Uri.parse(uri)));
                File src = copyToWork(Uri.parse(uri), new File(work, "src" + ext).getAbsolutePath());
                // 课件图片：直接给原文件代理 URL 供 Image 解码，绝不走视频转码
                if (isImageExt(ext)) {
                    String url = bridge.getLocalUrl() + "/_capacitor_file_" + src.getAbsolutePath();
                    call.resolve(new JSObject()
                            .put("url", url)
                            .put("duration", 0)
                            .put("codec", "image")
                            .put("transcoded", false));
                    return;
                }
                JSONObject info = ComposeEngine.probe(src.getAbsolutePath());
                String codec = info.optString("codec", "");
                double duration = info.optDouble("duration", 0);
                // 浏览器原生可解的编码直接返回原文件，零等待；只有 HEVC/AV1 等才需要转代理
                boolean needTranscode = !"h264".equals(codec);
                File out = new File(work, "preview.mp4");
                if (needTranscode) {
                    // 预览代理只用于画布拖动/抠图调参 + Web Audio 分析停顿，合成仍用原始 HEVC 无损。
                    // 压到 320 宽/10fps/ultrafast + 音频直接 copy，11 分钟素材从数分钟降到数十秒。
                    java.util.function.Consumer<Integer> onPct = pct -> {
                        JSObject ev = new JSObject();
                        ev.put("percent", pct);
                        notifyListeners("previewProgress", ev);
                    };
                    final String[] failLog = {null};
                    String[] cmd = {"-hide_banner", "-y", "-i", src.getAbsolutePath(),
                            "-vf", "fps=10,scale='min(320,iw)':-2",
                            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p",
                            "-c:a", "copy", "-movflags", "+faststart", out.getAbsolutePath()};
                    boolean ok = ComposeEngine.runStaticWithProgress(cmd, duration, onPct, failLog);
                    if (!ok) {
                        // 音频编码不兼容 copy 时回退转 AAC 48k
                        cmd = new String[]{"-hide_banner", "-y", "-i", src.getAbsolutePath(),
                                "-vf", "fps=10,scale='min(320,iw)':-2",
                                "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p",
                                "-c:a", "aac", "-b:a", "48k", "-movflags", "+faststart", out.getAbsolutePath()};
                        ok = ComposeEngine.runStaticWithProgress(cmd, duration, onPct, failLog);
                    }
                    if (!ok) throw new Exception("预览代理生成失败：" + (failLog[0] == null ? "未知原因" : failLog[0]));
                } else {
                    out = src;
                }
                String url = bridge.getLocalUrl() + "/_capacitor_file_" + out.getAbsolutePath();
                call.resolve(new JSObject()
                        .put("url", url)
                        .put("duration", duration)
                        .put("codec", codec)
                        .put("transcoded", needTranscode));
            } catch (Throwable e) {
                Log.e(TAG, "preparePreview failed", e);
                call.reject(e.getMessage() == null ? "预览生成失败：" + e.getClass().getSimpleName() : e.getMessage());
            } finally {
                // 不删除 work：预览代理还要被 WebView 读取；下次覆盖清理旧目录
                if (work != null) cleanOldPreviews(work);
            }
        }, "mc-preview").start();
    }

    private static void cleanOldPreviews(File current) {
        File base = current.getParentFile();
        if (base == null) return;
        File[] dirs = base.listFiles();
        if (dirs == null) return;
        for (File d : dirs) {
            if (d.isDirectory() && d.getName().startsWith("preview_") && !d.equals(current)
                    && System.currentTimeMillis() - d.lastModified() > 10 * 60 * 1000L) {
                deleteRecursive(d);
            }
        }
    }

    /** 主合成：teacherUri + slideUris[] + options(与 cloudComposeOptions 一致) */
    @PluginMethod
    public void compose(PluginCall call) {
        String teacherUri = call.getString("teacherUri");
        JSArray slideArr = call.getArray("slideUris");
        JSONObject opts = call.getObject("options");
        if (teacherUri == null || slideArr == null || slideArr.length() == 0 || opts == null) {
            call.reject("缺少素材或参数"); return;
        }
        final List<String> slideUris = new ArrayList<>();
        for (int i = 0; i < slideArr.length(); i++) {
            try { slideUris.add(slideArr.getString(i)); } catch (Exception ignored) {}
        }
        final JSONObject options = opts;
        call.setKeepAlive(true);
        new Thread(() -> {
            File work = null;
            try {
                work = new File(getContext().getFilesDir(), "compose_" + System.currentTimeMillis());
                if (!work.mkdirs()) throw new Exception("无法创建工作目录");
                List<String> teacherPaths = new ArrayList<>();
                teacherPaths.add(copyToWork(Uri.parse(teacherUri), new File(work, "teacher").getAbsolutePath()).getAbsolutePath());
                List<String> slidePaths = new ArrayList<>();
                for (int i = 0; i < slideUris.size(); i++) {
                    String ext = extOf(displayName(getContext().getContentResolver(), Uri.parse(slideUris.get(i))));
                    slidePaths.add(copyToWork(Uri.parse(slideUris.get(i)), new File(work, "slide_" + i + ext).getAbsolutePath()).getAbsolutePath());
                }
                ComposeEngine.Result res = new ComposeEngine().compose(work.getAbsolutePath(), options,
                        teacherPaths, slidePaths, (pct, stage) -> {
                            JSObject ev = new JSObject();
                            ev.put("percent", pct < 0 ? -1 : pct);
                            ev.put("stage", stage == null ? "" : stage);
                            notifyListeners("composeProgress", ev);
                        });
                // 保存到公共 Download/微课工坊转码/，登记 MediaStore，APP 与系统播放器均可访问
                String outName = "微课成片_" + System.currentTimeMillis() + ".mp4";
                Uri saved = saveToDownloads(new File(res.output), outName);
                // 保留一份在 app 私有目录供 WebView 通过 /_capacitor_file_ 播放（含 206 Range）
                File keep = new File(getContext().getFilesDir(), "last_result.mp4");
                try {
                    InputStream in = new java.io.FileInputStream(res.output);
                    OutputStream out = new FileOutputStream(keep);
                    byte[] buf = new byte[128 * 1024]; int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    in.close(); out.close();
                } catch (Exception ignored) {}
                JSObject r = new JSObject();
                r.put("path", saved == null ? res.output : saved.toString());
                r.put("playUrl", bridge.getLocalUrl() + "/_capacitor_file_" + keep.getAbsolutePath());
                r.put("displayPath", "Download/微课工坊转码/" + outName);
                r.put("duration", res.duration);
                r.put("size", new File(res.output).length());
                call.resolve(r);
            } catch (Throwable e) {
                Log.e(TAG, "compose failed", e);
                call.reject(e.getMessage() == null ? "合成失败：" + e.getClass().getSimpleName() : e.getMessage());
            } finally {
                if (work != null) deleteRecursive(work);
            }
        }, "mc-compose").start();
    }

    /** 取消正在进行的合成 */
    @PluginMethod
    public void cancel(PluginCall call) {
        try { com.arthenica.ffmpegkit.FFmpegKit.cancel(); } catch (Exception ignored) {}
        call.resolve();
    }

    /** 分享成片（交给系统，可发微工坊 / 微信 / 文件管理） */
    @PluginMethod
    public void share(PluginCall call) {
        String uri = call.getString("uri");
        if (uri == null) { call.reject("缺少 uri"); return; }
        Intent intent = new Intent(Intent.ACTION_SEND);
        intent.setType("video/mp4");
        intent.putExtra(Intent.EXTRA_STREAM, Uri.parse(uri));
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            getActivity().startActivity(Intent.createChooser(intent, "分享微课成片"));
            call.resolve();
        } catch (Exception e) {
            call.reject("无法分享：" + e.getMessage());
        }
    }

    /* ---------- 工具 ---------- */
    private File copyToWork(Uri uri, String target) throws Exception {
        String ext = extOf(displayName(getContext().getContentResolver(), uri));
        File dst = target.endsWith(ext) || new File(target).isDirectory()
                ? new File(target) : new File(target + ext);
        InputStream in = getContext().getContentResolver().openInputStream(uri);
        if (in == null) throw new Exception("无法读取所选文件，请重新选择");
        OutputStream out = new FileOutputStream(dst);
        try {
            byte[] buf = new byte[128 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        } finally { in.close(); out.close(); }
        if (dst.length() < 1024) throw new Exception("所选文件内容为空");
        return dst;
    }

    private Uri saveToDownloads(File src, String name) {
        ContentResolver cr = getContext().getContentResolver();
        try {
            if (android.os.Build.VERSION.SDK_INT >= 29) {
                ContentValues cv = new ContentValues();
                cv.put(MediaStore.Downloads.DISPLAY_NAME, name);
                cv.put(MediaStore.Downloads.MIME_TYPE, "video/mp4");
                cv.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/微课工坊转码");
                Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                if (uri == null) return null;
                OutputStream out = cr.openOutputStream(uri);
                InputStream in = new java.io.FileInputStream(src);
                try {
                    byte[] buf = new byte[128 * 1024]; int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                } finally { in.close(); out.close(); }
                return uri;
            } else {
                File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "微课工坊转码");
                if (!dir.exists()) dir.mkdirs();
                File dst = new File(dir, name);
                InputStream in = new java.io.FileInputStream(src);
                OutputStream out = new FileOutputStream(dst);
                try {
                    byte[] buf = new byte[128 * 1024]; int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                } finally { in.close(); out.close(); }
                android.media.MediaScannerConnection.scanFile(getContext(), new String[]{dst.getAbsolutePath()}, new String[]{"video/mp4"}, null);
                return Uri.fromFile(dst);
            }
        } catch (Exception e) {
            Log.w(TAG, "saveToDownloads failed", e);
            return null;
        }
    }

    private static String displayName(ContentResolver cr, Uri uri) {
        Cursor c = null;
        try {
            c = cr.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null);
            if (c != null && c.moveToFirst()) {
                String n = c.getString(0);
                if (n != null) return n;
            }
        } catch (Exception ignored) {} finally { if (c != null) c.close(); }
        String seg = uri.getLastPathSegment();
        return seg == null ? "video.mp4" : seg;
    }

    private static long fileSize(ContentResolver cr, Uri uri) {
        Cursor c = null;
        try {
            c = cr.query(uri, new String[]{OpenableColumns.SIZE}, null, null, null);
            if (c != null && c.moveToFirst() && !c.isNull(0)) return c.getLong(0);
        } catch (Exception ignored) {} finally { if (c != null) c.close(); }
        return 0;
    }

    private static String extOf(String name) {
        if (name == null) return ".mp4";
        int i = name.lastIndexOf('.');
        return i >= 0 ? name.substring(i).toLowerCase() : ".mp4";
    }

    private static boolean isImageExt(String ext) {
        if (ext == null) return false;
        String e = ext.toLowerCase();
        return e.equals(".jpg") || e.equals(".jpeg") || e.equals(".png")
                || e.equals(".webp") || e.equals(".bmp") || e.equals(".gif");
    }

    private static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteRecursive(k);
        f.delete();
    }
}
