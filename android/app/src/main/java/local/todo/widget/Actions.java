package local.todo.widget;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;

/** Receives every button press from either widget and from the add box. */
public class Actions extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        String key = intent.getStringExtra(Core.EXTRA_TASK);
        if (Core.ACTION_ROW.equals(action)) {
            String what = String.valueOf(intent.getStringExtra(Core.EXTRA_DO));
            if (what.equals("open")) {
                open(context, String.valueOf(intent.getStringExtra(Core.EXTRA_REF)));
                return;
            }
            action = what.equals("start") ? Core.ACTION_START : what.equals("done") ? Core.ACTION_DONE : null;
        }
        if (action == null) return;
        // Network work must not block the phone, and Android only gives a broadcast a short while.
        final PendingResult pending = goAsync();
        final Context app = context.getApplicationContext();
        final String act = action;
        new Thread(() -> {
            try {
                Core.apply(app, act, key, null);
                Core.sync(app);
            } finally {
                pending.finish();
            }
        }).start();
    }

    static Intent intent(Context context, String action, String key) {
        Intent intent = new Intent(context, Actions.class).setAction(action).putExtra(Core.EXTRA_TASK, key);
        // The data makes each button's intent distinct; extras alone do not.
        intent.setData(Uri.parse("todo://widget/" + action + "/" + Uri.encode(key)));
        return intent;
    }

    /** The address of the todo app, at a task if one is named. A task not yet numbered just opens the list. */
    static Intent view(String ref) {
        Uri uri = Uri.parse(BuildConfig.TODO_URL + "/" + (ref == null || ref.isEmpty() || ref.equals("null") ? "" : "#" + ref));
        return new Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    }

    private static void open(Context context, String ref) {
        try {
            context.startActivity(view(ref));
        } catch (RuntimeException e) {
            // No browser, or Android would not let a widget tap open one: nothing useful to do.
        }
    }
}
