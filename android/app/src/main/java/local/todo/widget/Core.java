package local.todo.widget;

import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;

/**
 * What every tap goes through. A tap is first written down on the phone and shown at once
 * ({@link #apply}); then the phone tries to send what it has written down and to fetch the list
 * ({@link #sync}). If the list is out of reach the changes stay written down, the widgets keep
 * showing them, and they are sent the next time the list answers.
 */
final class Core {
    static final String ACTION_REFRESH = "local.todo.widget.REFRESH";
    static final String ACTION_START = "local.todo.widget.START";
    static final String ACTION_STOP = "local.todo.widget.STOP";
    static final String ACTION_DONE = "local.todo.widget.DONE";
    static final String ACTION_ADD = "local.todo.widget.ADD";
    /** A tap inside the list; which row and what to do with it come as extras. */
    static final String ACTION_ROW = "local.todo.widget.ROW";
    static final String EXTRA_TASK = "task";
    static final String EXTRA_DO = "do";
    static final String EXTRA_REF = "ref";

    private static final String PREFS = "widget";
    private static final String KEY_STATE = "state";
    private static final String KEY_QUEUE = "queue";
    /** Guards what is kept on the phone. Never held while waiting for the network. */
    private static final Object LOCK = new Object();
    /** One conversation with the list at a time. */
    private static final Object NET = new Object();

    private Core() {}

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static WidgetState cached(Context context) {
        return WidgetState.fromJson(prefs(context).getString(KEY_STATE, null));
    }

    private static JSONArray queue(Context context) {
        return Outbox.parse(prefs(context).getString(KEY_QUEUE, null));
    }

    static int waiting(Context context) {
        return queue(context).length();
    }

    private static void keep(Context context, WidgetState state, JSONArray queue) {
        SharedPreferences.Editor editor = prefs(context).edit().putString(KEY_STATE, state.toJson());
        if (queue != null) editor.putString(KEY_QUEUE, queue.toString());
        editor.commit(); // written before anything is sent: a change must outlive the app being closed
    }

    /**
     * Write a tap down and show its result, without waiting for the list. Quick; no network.
     * `key` names the task (unused for stop and add); `add` is what was typed (add only).
     */
    static WidgetState apply(Context context, String action, String key, QuickAdd add) {
        WidgetState state;
        synchronized (LOCK) {
            long now = System.currentTimeMillis();
            state = cached(context);
            JSONArray queue = queue(context);
            JSONObject op = null;
            if (ACTION_START.equals(action) && key != null && !key.isEmpty()) {
                op = Outbox.op("POST", "/timer/start", Outbox.body("task_id", Outbox.taskValue(key)), now);
                state = state.afterStart(key, now);
            } else if (ACTION_STOP.equals(action)) {
                op = Outbox.op("POST", "/timer/stop", null, now);
                state = state.afterStop();
            } else if (ACTION_DONE.equals(action) && key != null && !key.isEmpty()) {
                op = Outbox.op("PATCH", "/tasks/" + key, Outbox.body("status", "done"), now);
                state = state.afterDone(key);
            } else if (ACTION_ADD.equals(action) && add != null && !add.title.isEmpty()) {
                try {
                    JSONObject body = new JSONObject().put("title", add.title);
                    if (add.category != null) body.put("category", add.category);
                    if (add.urgency != null) body.put("urgency", add.urgency);
                    op = Outbox.op("POST", "/tasks", body, now);
                    // Until the list gives the task a number, it goes by a stand-in name the list understands.
                    state = state.afterAdd("tmp-" + op.getString("id"), add.title, add.category, add.urgency);
                } catch (JSONException e) {
                    throw new IllegalStateException(e);
                }
            }
            if (op == null) return state;
            queue.put(op);
            // Only mention the queue once a send has failed; otherwise it would flash on every tap.
            if (state.waiting > 0) state = state.withWaiting(queue.length());
            keep(context, state.withRefused(null), queue);
            state = cached(context);
        }
        render(context, state);
        return state;
    }

    /**
     * Send what is written down, then fetch the list. Call from a background thread.
     * Whatever happens, the widgets end up showing the best available picture.
     */
    static WidgetState sync(Context context) {
        synchronized (NET) {
            String refused = null;
            try {
                // A tap can land while we are talking to the list, so go round until nothing is left.
                for (int round = 0; round < 3; round++) {
                    JSONArray sending;
                    synchronized (LOCK) {
                        sending = queue(context);
                    }
                    if (sending.length() > 0) {
                        String answer;
                        try {
                            answer = Api.send("POST", "/api/sync", Outbox.request(sending));
                        } catch (Api.Refused e) {
                            if (e.status != 400 && e.status != 413) throw e;
                            // The list will never take this batch. Keeping it would block every later change.
                            synchronized (LOCK) {
                                keep(context, cached(context), Outbox.afterDropping(queue(context), sending));
                            }
                            refused = "some changes made here could not be sent";
                            continue;
                        }
                        String reason = Outbox.refusal(answer);
                        if (reason != null) refused = reason;
                        synchronized (LOCK) {
                            keep(context, cached(context), Outbox.afterSync(queue(context), answer));
                        }
                    }
                    String widget = Api.get("/api/widget");
                    long at = System.currentTimeMillis();
                    synchronized (LOCK) {
                        if (queue(context).length() == 0) {
                            WidgetState fresh = WidgetState.parse(widget, at).withRefused(refused);
                            keep(context, fresh, null);
                            render(context, fresh);
                            return fresh;
                        }
                    }
                }
                return cached(context);
            } catch (Api.Refused e) {
                return failed(context, e.getMessage());
            } catch (IOException e) {
                return failed(context, "is Tailscale on?");
            } catch (JSONException e) {
                return failed(context, "the list sent something unexpected");
            }
        }
    }

    private static WidgetState failed(Context context, String reason) {
        WidgetState state;
        boolean waiting;
        synchronized (LOCK) {
            int count = queue(context).length();
            waiting = count > 0;
            state = cached(context).withProblem(reason).withWaiting(count);
            keep(context, state, null);
        }
        render(context, state);
        if (waiting) RefreshJob.retryWhenConnected(context);
        return state;
    }

    /** Redraw every widget of either kind. */
    static void render(Context context, WidgetState state) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        manager.updateAppWidget(new ComponentName(context, TodoWidget.class), TodoWidget.build(context, state));
        ComponentName list = new ComponentName(context, ListWidget.class);
        int[] ids = manager.getAppWidgetIds(list);
        if (ids.length > 0) {
            manager.updateAppWidget(list, ListWidget.build(context, state));
            manager.notifyAppWidgetViewDataChanged(ids, R.id.list);
        }
    }

    /** True while at least one widget of either kind is on a home screen. */
    static boolean anyWidgets(Context context) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        return manager.getAppWidgetIds(new ComponentName(context, TodoWidget.class)).length > 0
                || manager.getAppWidgetIds(new ComponentName(context, ListWidget.class)).length > 0;
    }
}
