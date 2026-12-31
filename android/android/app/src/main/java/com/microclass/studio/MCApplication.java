package com.microclass.studio;

import android.app.Application;
import android.content.Context;
import android.os.Process;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * 全局崩溃捕获：把 Java 层未捕获异常（含 UnsatisfiedLinkError 等 Error）写到
 * filesDir/last_crash.txt，下次打开 APP 时由 NativeComposer.engineInfo() 读回并提示用户，
 * 便于在无电脑连 logcat 的情况下直接定位闪退原因。
 */
public class MCApplication extends Application {
    private static final String TAG = "MCApplication";
    public static final String CRASH_FILE = "last_crash.txt";

    @Override
    public void onCreate() {
        super.onCreate();
        final Thread.UncaughtExceptionHandler prev = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((thread, ex) -> {
            try {
                StringWriter sw = new StringWriter();
                PrintWriter pw = new PrintWriter(sw);
                pw.println("time=" + new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.CHINA).format(new Date()));
                pw.println("thread=" + thread.getName() + " pid=" + Process.myPid());
                ex.printStackTrace(pw);
                pw.flush();
                File f = new File(getFilesDir(), CRASH_FILE);
                FileOutputStream out = new FileOutputStream(f);
                out.write(sw.toString().getBytes("UTF-8"));
                out.close();
                Log.e(TAG, "FATAL CRASH captured", ex);
            } catch (Throwable ignored) {}
            if (prev != null) prev.uncaughtException(thread, ex);
            else Process.killProcess(Process.myPid());
        });
    }

    /** 取出并清除上次崩溃日志，没有则返回 null */
    public static String consumeCrash(Context ctx) {
        try {
            File f = new File(ctx.getFilesDir(), CRASH_FILE);
            if (!f.exists()) return null;
            byte[] b = new byte[(int) f.length()];
            java.io.FileInputStream in = new java.io.FileInputStream(f);
            int off = 0, n;
            while (off < b.length && (n = in.read(b, off, b.length - off)) > 0) off += n;
            in.close();
            f.delete();
            return new String(b, 0, off, "UTF-8");
        } catch (Throwable e) {
            return null;
        }
    }
}
