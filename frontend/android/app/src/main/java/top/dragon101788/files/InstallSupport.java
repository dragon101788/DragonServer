package top.dragon101788.files;

import android.app.Activity;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import java.io.File;
import java.io.IOException;

/**
 * APK 安装与后台保活相关的权限入口。
 *
 * <p>安装未知应用：Android 8.0 起，发起安装的应用必须声明 REQUEST_INSTALL_PACKAGES，
 * 且用户要在系统设置里为本应用打开「允许安装未知应用」，两者缺一不可。
 * 客户端自更新的流程是：下载 APK → {@link #install} 唤起系统安装器。
 *
 * <p>电池优化：音乐前台服务和大文件传输在部分 ROM 上会被冻结，
 * 进入白名单后能稳定很多。
 */
final class InstallSupport {
    private InstallSupport() {}

    /** 当前是否已允许本应用安装 APK。Android 8 以下默认允许。 */
    static boolean canInstall(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true;
        return context.getPackageManager().canRequestPackageInstalls();
    }

    /** 跳「安装未知应用」授权页；返回 false 表示系统没有对应页面。 */
    static boolean requestInstallPermission(Activity activity) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false;
        Intent intent = new Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + activity.getPackageName()));
        try {
            activity.startActivity(intent);
            return true;
        } catch (Exception error) {
            try {
                activity.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES));
                return true;
            } catch (Exception ignored) {
                return false;
            }
        }
    }

    /** 唤起系统安装器；未授权或文件不可读时抛 IOException，由调用方提示。 */
    static void install(Context context, File apk) throws IOException {
        if (apk == null || !apk.isFile()) throw new IOException("安装包不存在");
        if (!canInstall(context)) throw new IOException("请先允许本应用安装未知应用");
        Uri uri = FileProvider.getUriForFile(
                context, context.getPackageName() + ".fileprovider", apk);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        // 个别 ROM 只认 ClipData 里的 URI 授权，双写一份更稳妥。
        intent.setClipData(ClipData.newRawUri("", uri));
        context.startActivity(intent);
    }

    /** 用 content:// URI（如 MediaStore 下载的结果）唤起系统安装器。 */
    static void installUri(Context context, Uri uri) throws IOException {
        if (uri == null) throw new IOException("安装包不存在");
        if (!canInstall(context)) throw new IOException("请先允许本应用安装未知应用");
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(intent);
    }

    /** 是否已在电池优化白名单里。 */
    static boolean ignoresBatteryOptimizations(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        PowerManager manager = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        return manager != null && manager.isIgnoringBatteryOptimizations(context.getPackageName());
    }

    /** 弹系统「忽略电池优化」确认框；没有该页面时退回白名单列表页。 */
    static boolean requestIgnoreBatteryOptimizations(Activity activity) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return false;
        try {
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            intent.setData(Uri.parse("package:" + activity.getPackageName()));
            activity.startActivity(intent);
            return true;
        } catch (Exception error) {
            try {
                activity.startActivity(
                        new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
                return true;
            } catch (Exception ignored) {
                return false;
            }
        }
    }
}
