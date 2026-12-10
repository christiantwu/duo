package local.todo.widget;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.view.View;
import android.widget.RemoteViews;

/**
 * The larger widget: everything under Now and Soon, to scroll through. Each row has a box to
 * tick it off and a button to start its timer; tapping the title opens the task in the app.
 */
public class ListWidget extends AppWidgetProvider {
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
        Core.render(context, Core.cached(context));
        context.sendBroadcast(Actions.intent(context, Core.ACTION_REFRESH, ""));
    }

    static RemoteViews build(Context context, WidgetState state) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_list);
        views.setTextViewText(R.id.summary, state.summary());

        // The task being timed stays in view above the list, however far the list is scrolled.
        boolean running = state.mode == WidgetState.Mode.RUNNING;
        views.setViewVisibility(R.id.timing, running ? View.VISIBLE : View.GONE);
        TodoWidget.clock(views, R.id.timing_clock, state);
        if (running) {
            views.setTextViewText(R.id.timing_title, state.title);
            views.setOnClickPendingIntent(R.id.timing_stop, TodoWidget.broadcast(context, Core.ACTION_STOP, ""));
            views.setOnClickPendingIntent(R.id.timing_title, TodoWidget.openApp(context, state.ref));
        }

        Intent rows = new Intent(context, ListService.class);
        rows.setData(Uri.parse(rows.toUri(Intent.URI_INTENT_SCHEME)));
        views.setRemoteAdapter(R.id.list, rows);
        views.setEmptyView(R.id.list, R.id.empty);
        views.setTextViewText(R.id.empty, state.mode == WidgetState.Mode.UNKNOWN ? state.headline() : "Nothing in Now or Soon.\nTap + to add a task.");

        // One intent shared by every row; each row fills in which task and what to do.
        Intent row = new Intent(context, Actions.class).setAction(Core.ACTION_ROW);
        views.setPendingIntentTemplate(R.id.list, PendingIntent.getBroadcast(context, 1, row, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE));

        views.setOnClickPendingIntent(R.id.add, TodoWidget.addBox(context));
        views.setOnClickPendingIntent(R.id.refresh, TodoWidget.broadcast(context, Core.ACTION_REFRESH, ""));
        views.setOnClickPendingIntent(R.id.label, TodoWidget.openApp(context, ""));
        return views;
    }
}
