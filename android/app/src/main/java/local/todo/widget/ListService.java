package local.todo.widget;

import android.content.Context;
import android.content.Intent;
import android.view.View;
import android.widget.RemoteViews;
import android.widget.RemoteViewsService;

import java.util.ArrayList;
import java.util.List;

/** Supplies the rows of the list widget from what is kept on the phone. Never touches the network. */
public class ListService extends RemoteViewsService {
    @Override
    public RemoteViewsFactory onGetViewFactory(Intent intent) {
        return new Rows(getApplicationContext());
    }

    static final class Rows implements RemoteViewsFactory {
        private final Context context;
        /** Each entry is a heading (a String) or a task (an Item). */
        private final List<Object> rows = new ArrayList<>();
        private String timing = "";

        Rows(Context context) {
            this.context = context;
        }

        @Override
        public void onCreate() {}

        @Override
        public void onDestroy() {}

        @Override
        public void onDataSetChanged() {
            WidgetState state = Core.cached(context);
            rows.clear();
            timing = state.mode == WidgetState.Mode.RUNNING ? state.taskKey : "";
            String group = "";
            for (WidgetState.Item item : state.items) {
                if (!item.group.equals(group)) {
                    group = item.group;
                    rows.add("now".equals(group) ? "NOW" : "SOON");
                }
                rows.add(item);
            }
        }

        @Override
        public int getCount() {
            return rows.size();
        }

        @Override
        public RemoteViews getViewAt(int position) {
            // The list can change between Android asking how many rows there are and asking for one.
            Object row = position < rows.size() ? rows.get(position) : "";
            if (row instanceof String) {
                RemoteViews heading = new RemoteViews(context.getPackageName(), R.layout.widget_heading);
                heading.setTextViewText(R.id.heading, (String) row);
                return heading;
            }
            WidgetState.Item item = (WidgetState.Item) row;
            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_row);
            views.setTextViewText(R.id.row_title, item.title);
            boolean timed = item.key.equals(timing);
            String detail = timed ? (item.detail.isEmpty() ? "Timing now" : "Timing now · " + item.detail) : item.detail;
            views.setTextViewText(R.id.row_detail, detail);
            views.setViewVisibility(R.id.row_detail, detail.isEmpty() ? View.GONE : View.VISIBLE);
            views.setViewVisibility(R.id.row_start, item.startable && !timed ? View.VISIBLE : View.GONE);
            views.setOnClickFillInIntent(R.id.row_done, fill("done", item));
            views.setOnClickFillInIntent(R.id.row_start, fill("start", item));
            views.setOnClickFillInIntent(R.id.row_open, fill("open", item));
            return views;
        }

        private static Intent fill(String what, WidgetState.Item item) {
            return new Intent().putExtra(Core.EXTRA_DO, what).putExtra(Core.EXTRA_TASK, item.key).putExtra(Core.EXTRA_REF, item.ref);
        }

        @Override
        public RemoteViews getLoadingView() {
            return null;
        }

        @Override
        public int getViewTypeCount() {
            return 2;
        }

        @Override
        public long getItemId(int position) {
            return position;
        }

        @Override
        public boolean hasStableIds() {
            return false;
        }
    }
}
