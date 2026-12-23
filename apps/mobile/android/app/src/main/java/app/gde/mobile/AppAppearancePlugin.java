package app.gde.mobile;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "AppAppearance")
public class AppAppearancePlugin extends Plugin {

    @PluginMethod
    public void setTheme(PluginCall call) {
        String theme = call.getString("theme");
        if (!"classic".equals(theme) && !"pipboy".equals(theme)) {
            call.reject("Unknown app theme.");
            return;
        }

        getActivity().runOnUiThread(() -> {
            ((MainActivity) getActivity()).applyAppTheme(theme);
            call.resolve();
        });
    }
}
