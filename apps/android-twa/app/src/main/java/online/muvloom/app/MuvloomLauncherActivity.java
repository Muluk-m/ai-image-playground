package online.muvloom.app;

import android.content.Intent;

import com.google.androidbrowserhelper.trusted.LauncherActivity;
import com.google.androidbrowserhelper.trusted.TwaLauncher;

/**
 * Custom Trusted Web Activity launcher that routes non-TWA devices (e.g. domestic
 * Android phones without Chrome / Edge) to {@link MuvloomWebViewFallbackActivity},
 * where {@code <input type="file">} is supported for reference image uploads.
 */
public class MuvloomLauncherActivity extends LauncherActivity {
    @Override
    protected TwaLauncher.FallbackStrategy getFallbackStrategy() {
        return (context, twaIntentBuilder, providerPackageName, completionCallback) -> {
            Intent intent = MuvloomWebViewFallbackActivity.createLaunchIntent(
                context,
                twaIntentBuilder.getUri()
            );
            context.startActivity(intent);
            if (completionCallback != null) {
                completionCallback.run();
            }
        };
    }
}
