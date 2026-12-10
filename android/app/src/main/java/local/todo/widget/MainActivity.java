package local.todo.widget;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.widget.FrameLayout;
import android.widget.TextView;

/** A single screen: how to add the widget, a live copy of what it shows, and a refresh button. */
public class MainActivity extends Activity {
    private final SharedPreferences.OnSharedPreferenceChangeListener onChange = (prefs, key) -> runOnUiThread(this::showState);

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.main);
        findViewById(R.id.refresh_now).setOnClickListener((view) -> refresh());
        findViewById(R.id.add_task).setOnClickListener((view) -> startActivity(new Intent(this, AddActivity.class)));
        findViewById(R.id.open_app).setOnClickListener((view) -> startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(BuildConfig.TODO_URL + "/"))));
    }

    @Override
    protected void onResume() {
        super.onResume();
        Core.prefs(this).registerOnSharedPreferenceChangeListener(onChange);
        showState();
        refresh();
    }

    @Override
    protected void onPause() {
        Core.prefs(this).unregisterOnSharedPreferenceChangeListener(onChange);
        super.onPause();
    }

    private void refresh() {
        ((TextView) findViewById(R.id.status)).setText("Checking your list…");
        new Thread(() -> {
            Core.sync(getApplicationContext());
            runOnUiThread(this::showState);
        }).start();
    }

    private void showState() {
        WidgetState state = Core.cached(this);
        FrameLayout preview = findViewById(R.id.preview);
        preview.removeAllViews();
        preview.addView(TodoWidget.build(this, state).apply(getApplicationContext(), preview));
        TextView status = findViewById(R.id.status);
        if (state.waiting > 0) status.setText((state.waiting == 1 ? "1 change is" : state.waiting + " changes are") + " saved on this phone and will be sent when your list is in reach.");
        else if (state.problem != null) status.setText("Could not refresh: " + state.problem);
        else if (state.refused != null) status.setText("Not saved: " + state.refused);
        else if (state.mode == WidgetState.Mode.UNKNOWN) status.setText("Not loaded yet.");
        else status.setText("Up to date.");
    }
}
