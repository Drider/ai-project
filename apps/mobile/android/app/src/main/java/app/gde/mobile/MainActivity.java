package app.gde.mobile;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private String currentAppTheme = "classic";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(AppAppearancePlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }

    @Override
    public void onConfigurationChanged(android.content.res.Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        getWindow().getDecorView().post(() -> applyAppTheme(currentAppTheme));
    }

    void applyAppTheme(String theme) {
        currentAppTheme = theme;
        runOnUiThread(() -> {
            android.view.Window window = getWindow();
            android.view.View decorView = window.getDecorView();
            boolean pipboy = "pipboy".equals(theme);
            decorView.setBackgroundColor(android.graphics.Color.parseColor(pipboy ? "#041008" : "#ffffff"));

            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
                window.setStatusBarContrastEnforced(false);
                window.setNavigationBarContrastEnforced(false);
            }

            androidx.core.view.WindowInsetsControllerCompat controller =
                androidx.core.view.WindowCompat.getInsetsController(window, decorView);
            controller.setAppearanceLightStatusBars(!pipboy);
            controller.setAppearanceLightNavigationBars(!pipboy);
        });
    }
}
