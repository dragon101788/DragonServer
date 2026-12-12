package top.dragon101788.files;

import android.content.Intent;
import android.os.Bundle;
import android.view.View;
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
}
