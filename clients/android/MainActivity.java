package io.github.alijvhr.devnow;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.WindowInsets;
import android.webkit.*;
import java.util.ArrayList;

public final class MainActivity extends Activity {
    static { System.loadLibrary("devnow_client"); }
    private static native String launcher(String saved, boolean error);
    private static native String connect(String request);
    private static native boolean allowed(String base, String destination);

    private WebView view;
    private String server;
    private ValueCallback<Uri[]> chooser;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        view = new WebView(this);
        android.widget.FrameLayout frame = new android.widget.FrameLayout(this);
        frame.addView(view);
        setContentView(frame);
        if (android.os.Build.VERSION.SDK_INT >= 35) {
            frame.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets edges = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(edges.left, edges.top, edges.right, edges.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        WebSettings settings = view.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setDomStorageEnabled(true);
        settings.setJavaScriptEnabled(true);
        view.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView web, WebResourceRequest request) {
                if (!request.isForMainFrame()) return false;
                String url = request.getUrl().toString();
                if (server != null) return !allowed(server, url);
                String next = connect(url);
                if (next.isEmpty()) {
                    prompt(true);
                } else {
                    server = next;
                    getPreferences(MODE_PRIVATE).edit().putString("server", server).apply();
                    view.loadUrl(server);
                }
                return true;
            }
        });
        view.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView web, ValueCallback<Uri[]> callback,
                                                        FileChooserParams params) {
                if (chooser != null || server == null) return false;
                try {
                    Intent picker = params.createIntent();
                    if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                        picker.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    }
                    startActivityForResult(picker, 1);
                    chooser = callback;
                    return true;
                } catch (android.content.ActivityNotFoundException e) {
                    return false;
                }
            }
        });
        prompt(false);
    }

    private void prompt(boolean error) {
        String saved = getPreferences(MODE_PRIVATE).getString("server", "");
        view.loadDataWithBaseURL("https://launcher.invalid/", launcher(saved, error), "text/html", "UTF-8", null);
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == 1 && chooser != null) {
            ValueCallback<Uri[]> callback = chooser;
            chooser = null;
            ClipData clip = result == RESULT_OK && data != null ? data.getClipData() : null;
            if (clip != null) {
                ArrayList<Uri> files = new ArrayList<>();
                for (int i = 0; i < clip.getItemCount(); i++) {
                    Uri uri = clip.getItemAt(i).getUri();
                    if (uri != null) files.add(uri);
                }
                if (!files.isEmpty()) {
                    callback.onReceiveValue(files.toArray(new Uri[0]));
                    return;
                }
            }
            callback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
        }
    }

    @Override public void onBackPressed() {
        if (server != null) recreate();
        else super.onBackPressed();
    }

    @Override protected void onDestroy() {
        if (chooser != null) chooser.onReceiveValue(null);
        ((android.view.ViewGroup) view.getParent()).removeView(view);
        view.destroy();
        super.onDestroy();
    }
}
