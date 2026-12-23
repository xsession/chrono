package hu.codelayer.chrono;

import android.os.Bundle;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // The back button and gesture close what is open in the app (src/phone.ts);
        // with nothing left to close, the app goes to the background.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                getBridge().getWebView().evaluateJavascript("window.chronoBack ? window.chronoBack() : false", (closed) -> {
                    if (!"true".equals(closed)) moveTaskToBack(true);
                });
            }
        });
    }
}
