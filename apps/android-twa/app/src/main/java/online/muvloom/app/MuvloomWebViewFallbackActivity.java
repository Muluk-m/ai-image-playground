package online.muvloom.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.KeyEvent;
import android.view.ViewGroup;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * WebView fallback for Android devices without a TWA-capable browser.
 * Implements {@link WebChromeClient#onShowFileChooser} for reference image uploads,
 * native {@code blob:} download persistence for generated outputs, and strict
 * same-origin navigation enforcement (including main-frame POST requests).
 */
public class MuvloomWebViewFallbackActivity extends Activity {
    private static final String EXTRA_LAUNCH_URI = "online.muvloom.app.EXTRA_LAUNCH_URI";
    private static final int FILE_CHOOSER_REQUEST_CODE = 1001;
    private static final int CREATE_DOCUMENT_REQUEST_CODE = 1002;
    private static final int MAX_BLOB_BYTES = 50 * 1024 * 1024;
    private static final int MAX_BASE64_CHARS = ((MAX_BLOB_BYTES / 3) + 2) * 4;
    private static final String JS_BRIDGE_NAME = "MuvloomAndroidBridge";

    private static final String BLOB_FILENAME_HOOK_JS = "(function(){"
        + "if(window.__muvloomBlobHooked){return;}"
        + "window.__muvloomBlobHooked=true;"
        + "window.__muvloomBlobNames=Object.create(null);"
        + "var orig=HTMLAnchorElement.prototype.click;"
        + "HTMLAnchorElement.prototype.click=function(){"
        + "try{"
        + "if(this.href&&this.href.indexOf('blob:')===0&&this.download){"
        + "window.__muvloomBlobNames[this.href]=this.download;"
        + "}"
        + "}catch(e){}"
        + "return orig.apply(this,arguments);"
        + "};"
        + "})();";

    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();
    private WebView webView;
    private ValueCallback<Uri[]> pendingFileCallback;
    private byte[] pendingDownloadBytes;
    private volatile String allowedHost;
    private volatile Uri defaultLaunchUri;

    public static Intent createLaunchIntent(Context context, Uri launchUri) {
        Intent intent = new Intent(context, MuvloomWebViewFallbackActivity.class);
        if (launchUri != null) {
            intent.putExtra(EXTRA_LAUNCH_URI, launchUri.toString());
        }
        return intent;
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        allowedHost = getString(R.string.host_name);
        defaultLaunchUri = Uri.parse(getString(R.string.launch_url));
        Uri launchUri = resolveLaunchUri(getIntent());

        getWindow().setStatusBarColor(getColor(R.color.colorPrimaryDark));
        getWindow().setNavigationBarColor(getColor(R.color.navigationColorDark));

        webView = new WebView(this);
        webView.setBackgroundColor(getColor(R.color.backgroundColor));
        webView.setLayoutParams(new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(false);
        settings.setMediaPlaybackRequiresUserGesture(false);

        webView.addJavascriptInterface(new DownloadBridge(), JS_BRIDGE_NAME);
        webView.setWebViewClient(createWebViewClient());
        webView.setWebChromeClient(createWebChromeClient());
        webView.setDownloadListener(createDownloadListener());

        setContentView(webView);

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl(launchUri.toString());
        }
    }

    private Uri resolveLaunchUri(Intent intent) {
        if (intent == null) {
            return defaultLaunchUri;
        }
        String raw = intent.getStringExtra(EXTRA_LAUNCH_URI);
        if (raw == null || raw.isEmpty()) {
            return defaultLaunchUri;
        }
        Uri candidate = Uri.parse(raw);
        return isAllowedOrigin(candidate) ? candidate : defaultLaunchUri;
    }

    private boolean isAllowedOrigin(Uri uri) {
        if (uri == null) {
            return false;
        }
        String host = allowedHost;
        int port = uri.getPort();
        return "https".equalsIgnoreCase(uri.getScheme())
            && (port == -1 || port == 443)
            && host != null
            && host.equalsIgnoreCase(uri.getHost());
    }

    private boolean isCurrentPageAllowed() {
        if (webView == null) {
            return false;
        }
        String currentUrl = webView.getUrl();
        return currentUrl != null && isAllowedOrigin(Uri.parse(currentUrl));
    }

    private WebViewClient createWebViewClient() {
        return new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request != null ? request.getUrl() : null;
                if (uri == null) {
                    return true;
                }
                if (isAllowedOrigin(uri)) {
                    return false;
                }
                String scheme = uri.getScheme();
                if ("https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme)) {
                    openExternalUri(uri);
                }
                return true;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                // Enforce origin check on all main-frame navigations, including form POSTs
                // which bypass shouldOverrideUrlLoading in Android WebView.
                if (request != null && request.isForMainFrame() && !isAllowedOrigin(request.getUrl())) {
                    return new WebResourceResponse(
                        "text/plain",
                        "utf-8",
                        403,
                        "Forbidden",
                        Collections.emptyMap(),
                        new ByteArrayInputStream(new byte[0])
                    );
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                if (url != null && !isAllowedOrigin(Uri.parse(url))) {
                    view.stopLoading();
                    view.loadUrl(defaultLaunchUri.toString());
                    return;
                }
                super.onPageStarted(view, url, favicon);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (url != null && isAllowedOrigin(Uri.parse(url))) {
                    view.evaluateJavascript(BLOB_FILENAME_HOOK_JS, null);
                }
            }
        };
    }

    private WebChromeClient createWebChromeClient() {
        return new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(
                WebView view,
                ValueCallback<Uri[]> filePathCallback,
                FileChooserParams fileChooserParams
            ) {
                cancelPendingFileCallback();
                if (!isCurrentPageAllowed()) {
                    filePathCallback.onReceiveValue(null);
                    return true;
                }
                pendingFileCallback = filePathCallback;

                Intent chooserIntent;
                try {
                    chooserIntent = fileChooserParams != null
                        ? fileChooserParams.createIntent()
                        : new Intent(Intent.ACTION_GET_CONTENT).setType("*/*");
                    if (fileChooserParams != null
                        && fileChooserParams.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                        chooserIntent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    }
                    startActivityForResult(chooserIntent, FILE_CHOOSER_REQUEST_CODE);
                    return true;
                } catch (ActivityNotFoundException ignored) {
                    cancelPendingFileCallback();
                    return false;
                }
            }
        };
    }

    private DownloadListener createDownloadListener() {
        return (url, userAgent, contentDisposition, mimetype, contentLength) -> {
            if (url == null || !isCurrentPageAllowed()) {
                return;
            }
            if (url.startsWith("blob:https://")) {
                String expectedPrefix = "blob:https://" + allowedHost + "/";
                if (!url.toLowerCase(Locale.US)
                    .startsWith(expectedPrefix.toLowerCase(Locale.US))) {
                    return;
                }
                String suggestedName = sanitizeFilename(
                    URLUtil.guessFileName(url, contentDisposition, mimetype)
                );
                String mime = sanitizeMimeType(mimetype);
                fetchBlobAndSave(url, suggestedName, mime);
                return;
            }
            Uri uri = Uri.parse(url);
            if ("https".equalsIgnoreCase(uri.getScheme())) {
                openExternalUri(uri);
            }
        };
    }

    private void fetchBlobAndSave(String blobUrl, String filename, String mimeType) {
        if (webView == null) {
            return;
        }
        String js = "(function(){"
            + "var u=" + JSONObject.quote(blobUrl) + ";"
            + "var name=" + JSONObject.quote(filename) + ";"
            + "var mime=" + JSONObject.quote(mimeType) + ";"
            + "if(window.__muvloomBlobNames&&window.__muvloomBlobNames[u]){"
            + "name=window.__muvloomBlobNames[u];"
            + "delete window.__muvloomBlobNames[u];"
            + "}"
            + "fetch(u).then(function(r){return r.blob();}).then(function(b){"
            + "if(b.size>" + MAX_BLOB_BYTES + "){return;}"
            + "var resolvedMime=b.type||mime;"
            + "var fr=new FileReader();"
            + "fr.onloadend=function(){"
            + "var res=typeof fr.result==='string'?fr.result:'';"
            + "var idx=res.indexOf(',');"
            + "if(idx>=0&&window." + JS_BRIDGE_NAME + "){"
            + "window." + JS_BRIDGE_NAME + ".saveBase64Download(res.slice(idx+1),name,resolvedMime);"
            + "}"
            + "};"
            + "fr.readAsDataURL(b);"
            + "}).catch(function(){});"
            + "})();";
        webView.evaluateJavascript(js, null);
    }

    private final class DownloadBridge {
        @JavascriptInterface
        public void saveBase64Download(String base64Data, String rawFilename, String rawMimeType) {
            if (base64Data == null || base64Data.isEmpty() || base64Data.length() > MAX_BASE64_CHARS) {
                return;
            }
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed() || !isCurrentPageAllowed()) {
                    return;
                }
                String filename = sanitizeFilename(rawFilename);
                String mimeType = sanitizeMimeType(rawMimeType);
                ioExecutor.execute(() -> {
                    byte[] bytes;
                    try {
                        bytes = Base64.decode(base64Data, Base64.DEFAULT);
                    } catch (IllegalArgumentException ignored) {
                        return;
                    }
                    if (bytes.length == 0 || bytes.length > MAX_BLOB_BYTES) {
                        return;
                    }
                    persistDownloadedBytes(bytes, filename, mimeType);
                });
            });
        }
    }

    private void persistDownloadedBytes(byte[] bytes, String filename, String mimeType) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, filename);
            values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
            values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
            values.put(MediaStore.Downloads.IS_PENDING, 1);

            ContentResolver resolver = getContentResolver();
            Uri itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (itemUri == null) {
                return;
            }
            try (OutputStream out = resolver.openOutputStream(itemUri)) {
                if (out == null) {
                    resolver.delete(itemUri, null, null);
                    return;
                }
                out.write(bytes);
                out.flush();
            } catch (IOException ignored) {
                resolver.delete(itemUri, null, null);
                return;
            }
            ContentValues doneValues = new ContentValues();
            doneValues.put(MediaStore.Downloads.IS_PENDING, 0);
            resolver.update(itemUri, doneValues, null, null);
            runOnUiThread(() -> {
                if (!isFinishing() && !isDestroyed()) {
                    Toast.makeText(this, filename, Toast.LENGTH_SHORT).show();
                }
            });
            return;
        }

        // API 24-28: use Storage Access Framework so no WRITE_EXTERNAL_STORAGE permission is needed.
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed()) {
                return;
            }
            pendingDownloadBytes = bytes;
            Intent createIntent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
            createIntent.addCategory(Intent.CATEGORY_OPENABLE);
            createIntent.setType(mimeType);
            createIntent.putExtra(Intent.EXTRA_TITLE, filename);
            try {
                startActivityForResult(createIntent, CREATE_DOCUMENT_REQUEST_CODE);
            } catch (ActivityNotFoundException ignored) {
                pendingDownloadBytes = null;
            }
        });
    }

    private static String sanitizeFilename(String raw) {
        if (raw == null || raw.trim().isEmpty()) {
            return "muvloom-download";
        }
        String cleaned = raw.trim()
            .replace('/', '_')
            .replace('\\', '_')
            .replace("..", "_");
        return cleaned.isEmpty() ? "muvloom-download" : cleaned;
    }

    private static String sanitizeMimeType(String raw) {
        if (raw == null) {
            return "application/octet-stream";
        }
        String trimmed = raw.trim();
        int semi = trimmed.indexOf(';');
        if (semi >= 0) {
            trimmed = trimmed.substring(0, semi).trim();
        }
        return trimmed.isEmpty() ? "application/octet-stream" : trimmed;
    }

    private void openExternalUri(Uri uri) {
        try {
            Intent viewIntent = new Intent(Intent.ACTION_VIEW, uri);
            viewIntent.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(viewIntent);
        } catch (ActivityNotFoundException ignored) {
            // No external browser installed; stay inside the current page.
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == FILE_CHOOSER_REQUEST_CODE && pendingFileCallback != null) {
            ValueCallback<Uri[]> callback = pendingFileCallback;
            pendingFileCallback = null;
            callback.onReceiveValue(parseFileChooserResult(resultCode, data));
            return;
        }
        if (requestCode == CREATE_DOCUMENT_REQUEST_CODE && pendingDownloadBytes != null) {
            byte[] bytes = pendingDownloadBytes;
            pendingDownloadBytes = null;
            if (resultCode == Activity.RESULT_OK && data != null && data.getData() != null) {
                Uri targetUri = data.getData();
                ioExecutor.execute(() -> {
                    try (OutputStream out = getContentResolver().openOutputStream(targetUri)) {
                        if (out != null) {
                            out.write(bytes);
                            out.flush();
                        }
                    } catch (IOException ignored) {
                        // Best-effort save when user picked a target URI.
                    }
                });
            }
        }
    }

    private static Uri[] parseFileChooserResult(int resultCode, Intent data) {
        if (resultCode != Activity.RESULT_OK || data == null) {
            return null;
        }
        ClipData clipData = data.getClipData();
        if (clipData != null && clipData.getItemCount() > 0) {
            List<Uri> uris = new ArrayList<>(clipData.getItemCount());
            for (int i = 0; i < clipData.getItemCount(); i++) {
                Uri itemUri = clipData.getItemAt(i).getUri();
                if (itemUri != null) {
                    uris.add(itemUri);
                }
            }
            return uris.isEmpty() ? null : uris.toArray(new Uri[0]);
        }
        return WebChromeClient.FileChooserParams.parseResult(resultCode, data);
    }

    private void cancelPendingFileCallback() {
        if (pendingFileCallback != null) {
            pendingFileCallback.onReceiveValue(null);
            pendingFileCallback = null;
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && webView != null && webView.canGoBack()) {
            webView.goBack();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (webView != null) {
            webView.onPause();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.onResume();
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) {
            webView.saveState(outState);
        }
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
    }

    @Override
    protected void onDestroy() {
        cancelPendingFileCallback();
        pendingDownloadBytes = null;
        ioExecutor.shutdownNow();
        if (webView != null) {
            webView.removeJavascriptInterface(JS_BRIDGE_NAME);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
