package top.dragon101788.files;

import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.TextView;

import androidx.appcompat.app.AppCompatActivity;

public class SettingsActivity extends AppCompatActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_settings);

        EditText input = findViewById(R.id.server_url);
        TextView hint = findViewById(R.id.server_default);
        TextView error = findViewById(R.id.server_error);
        TextView storageStatus = findViewById(R.id.storage_status);
        Button storageButton = findViewById(R.id.storage_permission);

        storageButton.setOnClickListener(v -> requestStorageAccess());
        findViewById(R.id.install_permission).setOnClickListener(
                v -> InstallSupport.requestInstallPermission(this));
        findViewById(R.id.battery_permission).setOnClickListener(
                v -> InstallSupport.requestIgnoreBatteryOptimizations(this));

        input.setText(ServerSettings.getUrl(this));
        hint.setText(getString(R.string.server_default_hint, ServerSettings.DEFAULT_URL));

        findViewById(R.id.server_save).setOnClickListener(v -> {
            error.setVisibility(View.GONE);
            try {
                String normalized = ServerSettings.normalize(input.getText().toString());
                ServerSettings.setUrl(this, normalized);
                Intent intent = new Intent(this, MainActivity.class);
                intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                startActivity(intent);
                finish();
            } catch (IllegalArgumentException e) {
                error.setText(e.getMessage());
                error.setVisibility(View.VISIBLE);
            }
        });

        findViewById(R.id.server_reset).setOnClickListener(v -> {
            input.setText(ServerSettings.DEFAULT_URL);
            input.setSelection(input.getText().length());
            error.setVisibility(View.GONE);
        });

        findViewById(R.id.server_cancel).setOnClickListener(v -> finish());
    }

    @Override
    protected void onResume() {
        super.onResume();
        refreshStorageUi();
        refreshInstallUi();
        refreshBatteryUi();
    }

    private void refreshStorageUi() {
        boolean granted = LocalFs.hasStorageAccess(this);
        TextView status = findViewById(R.id.storage_status);
        Button button = findViewById(R.id.storage_permission);
        status.setText(granted ? R.string.storage_granted : R.string.storage_denied);
        button.setEnabled(!granted);
    }

    private void refreshInstallUi() {
        boolean granted = InstallSupport.canInstall(this);
        TextView status = findViewById(R.id.install_status);
        Button button = findViewById(R.id.install_permission);
        status.setText(granted ? R.string.install_granted : R.string.install_denied);
        button.setEnabled(!granted);
    }

    private void refreshBatteryUi() {
        boolean granted = InstallSupport.ignoresBatteryOptimizations(this);
        TextView status = findViewById(R.id.battery_status);
        Button button = findViewById(R.id.battery_permission);
        status.setText(granted ? R.string.battery_granted : R.string.battery_denied);
        button.setEnabled(!granted);
    }

    private void requestStorageAccess() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                startActivity(new Intent(
                        Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                        Uri.parse("package:" + getPackageName())));
            } catch (Exception error) {
                try {
                    startActivity(new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
                } catch (Exception ignored) {
                    // 系统没有对应设置页时保持静默
                }
            }
        } else {
            requestPermissions(new String[]{
                    android.Manifest.permission.READ_EXTERNAL_STORAGE,
                    android.Manifest.permission.WRITE_EXTERNAL_STORAGE,
            }, 1001);
        }
    }
}
