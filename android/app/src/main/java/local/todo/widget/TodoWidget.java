package local.todo.widget;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;
import android.view.View;
import android.widget.RemoteViews;

/**
 * The small home-screen widget: the task being timed with its running clock, or else the next
 * task. Buttons act on the list directly; tapping the task opens the app.
 */
public class TodoWidget extends AppWidgetProvider {
    @Override
    public void onEnabled(Context context) {
        RefreshJob.schedule(context);
    }

    @Override
    public void onDisabled(Context context) {
        if (!Core.anyWidgets(context)) RefreshJob.cancel(context);
    }

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        RefreshJob.schedule(context);
        Core.render(context, Core.cached(context)); // show what we know at once, then fetch
        context.sendBroadcast(Actions.intent(context, Core.ACTION_REFRESH, ""));
    }

    /** The widget's contents for a given state. Also used by the app's own preview. */
    static RemoteViews build(Context context, WidgetState state) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget);
        views.setTextViewText(R.id.label, state.label());
        views.setTextViewText(R.id.title, state.headline());
        views.setTextViewText(R.id.detail, state.subline());

        // While timing, the title keeps to one line so the clock always has room, however small
        // the launcher makes the widget.
        views.setInt(R.id.title, "setMaxLines", state.mode == WidgetState.Mode.RUNNING ? 1 : 2);
        clock(views, R.id.clock, state);

        if (state.hasTask()) {
            boolean running = state.mode == WidgetState.Mode.RUNNING;
            views.setViewVisibility(R.id.buttons, View.VISIBLE);
            views.setTextViewText(R.id.primary, state.primaryLabel());
            views.setOnClickPendingIntent(R.id.primary, broadcast(context, running ? Core.ACTION_STOP : Core.ACTION_START, state.taskKey));
            views.setOnClickPendingIntent(R.id.secondary, broadcast(context, Core.ACTION_DONE, state.taskKey));
        } else {
            views.setViewVisibility(R.id.buttons, View.GONE);
        }

        views.setOnClickPendingIntent(R.id.add, addBox(context));
        views.setOnClickPendingIntent(R.id.refresh, broadcast(context, Core.ACTION_REFRESH, ""));
        views.setOnClickPendingIntent(R.id.open, openApp(context, state.hasTask() ? state.ref : ""));
        return views;
    }

    /** Android's own counting clock: it keeps time by itself, with no refresh needed. */
    static void clock(RemoteViews views, int id, WidgetState state) {
        if (state.mode == WidgetState.Mode.RUNNING) {
            long base = SystemClock.elapsedRealtime() - state.elapsedMillis(System.currentTimeMillis());
            views.setChronometer(id, base, null, true);
            views.setViewVisibility(id, View.VISIBLE);
        } else {
            views.setChronometer(id, SystemClock.elapsedRealtime(), null, false);
            views.setViewVisibility(id, View.GONE);
        }
    }

    static PendingIntent broadcast(Context context, String action, String key) {
        return PendingIntent.getBroadcast(context, 0, Actions.intent(context, action, key), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    /** Opens the box for typing a new task. */
    static PendingIntent addBox(Context context) {
        Intent intent = new Intent(context, AddActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    /** Opens the todo app (the installed web app, or the browser) at the task. */
    static PendingIntent openApp(Context context, String ref) {
        return PendingIntent.getActivity(context, ref.hashCode(), Actions.view(ref), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
}
