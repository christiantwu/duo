package local.todo.widget;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * What the widgets show, worked out from the list's answer and from anything done on the phone
 * since. Plain Java with no Android in it, so it can be tested on an ordinary computer.
 *
 * Tasks are named by a key: the task's number as text ("12"), or, for a task added on this phone
 * that the list has not numbered yet, a stand-in name ("tmp-…") that the list understands.
 */
final class WidgetState {
    enum Mode { RUNNING, NEXT, CLEAR, UNKNOWN }

    /** One row of the list widget. */
    static final class Item {
        final String key;
        final String ref;
        final String title;
        /** "now" or "soon". */
        final String group;
        final String detail;
        /** False for a task that cannot be started yet (it waits for another, or has a later start date). */
        final boolean startable;

        Item(String key, String ref, String title, String group, String detail, boolean startable) {
            this.key = key;
            this.ref = ref;
            this.title = title;
            this.group = group;
            this.detail = detail;
            this.startable = startable;
        }

    }

    final Mode mode;
    final String taskKey;
    final String ref;
    final String title;
    final String detail;
    /** Seconds the timer had run when the list answered (or 0 for a timer started on this phone). */
    final long seconds;
    /** Wall-clock time of that answer, in milliseconds. */
    final long fetchedAt;
    final int inbox;
    /** Why the last refresh failed, or null if it worked. The rest is then the last known state. */
    final String problem;
    /** A change the list would not accept, in its own words; shown until the next refresh. Or null. */
    final String refused;
    /** Now and Soon, in the list's own order. */
    final List<Item> items;
    /** Category names, for "#work" in quick add. */
    final List<String> categories;
    /** Changes made on this phone that the list has not received yet. */
    final int waiting;

    private WidgetState(Mode mode, String taskKey, String ref, String title, String detail, long seconds, long fetchedAt, int inbox, String problem, String refused,
                        List<Item> items, List<String> categories, int waiting) {
        this.mode = mode;
        this.taskKey = taskKey;
        this.ref = ref;
        this.title = title;
        this.detail = detail;
        this.seconds = seconds;
        this.fetchedAt = fetchedAt;
        this.inbox = inbox;
        this.problem = problem;
        this.refused = refused;
        this.items = Collections.unmodifiableList(items);
        this.categories = Collections.unmodifiableList(categories);
        this.waiting = waiting;
    }

    /** Before anything has been fetched. */
    static WidgetState unknown() {
        return new WidgetState(Mode.UNKNOWN, "", "", "", "", 0, 0, 0, null, null, new ArrayList<>(), new ArrayList<>(), 0);
    }

    /** Read the answer of GET /api/widget. */
    static WidgetState parse(String json, long fetchedAt) throws JSONException {
        JSONObject root = new JSONObject(json);
        int inbox = root.has("counts") ? root.getJSONObject("counts").optInt("inbox", 0) : 0;
        List<Item> items = new ArrayList<>();
        JSONArray list = root.optJSONArray("list");
        for (int i = 0; list != null && i < list.length(); i++) {
            JSONObject o = list.getJSONObject(i);
            items.add(new Item(String.valueOf(o.getInt("task_id")), o.optString("ref"), o.optString("title"), o.optString("group", "soon"), o.optString("detail"), o.optBoolean("startable", true)));
        }
        List<String> categories = new ArrayList<>();
        JSONArray names = root.optJSONArray("categories");
        for (int i = 0; names != null && i < names.length(); i++) categories.add(names.getString(i));
        if (!root.isNull("timer")) {
            JSONObject t = root.getJSONObject("timer");
            return new WidgetState(Mode.RUNNING, String.valueOf(t.getInt("task_id")), t.optString("ref"), t.optString("title"), t.optString("detail"), t.optLong("seconds", 0), fetchedAt, inbox, null, null, items, categories, 0);
        }
        if (!root.isNull("next")) {
            JSONObject n = root.getJSONObject("next");
            return new WidgetState(Mode.NEXT, String.valueOf(n.getInt("task_id")), n.optString("ref"), n.optString("title"), n.optString("detail"), 0, fetchedAt, inbox, null, null, items, categories, 0);
        }
        return new WidgetState(Mode.CLEAR, "", "", "", "", 0, fetchedAt, inbox, null, null, items, categories, 0);
    }

    /** The same state, marked as not refreshed, with the reason. */
    WidgetState withProblem(String reason) {
        return new WidgetState(mode, taskKey, ref, title, detail, seconds, fetchedAt, inbox, reason, refused, items, categories, waiting);
    }

    /** The same state, with the number of changes still to be sent. */
    WidgetState withWaiting(int count) {
        return new WidgetState(mode, taskKey, ref, title, detail, seconds, fetchedAt, inbox, problem, refused, items, categories, count);
    }

    /** The same state, noting a change the list refused. */
    WidgetState withRefused(String reason) {
        return new WidgetState(mode, taskKey, ref, title, detail, seconds, fetchedAt, inbox, problem, reason, items, categories, waiting);
    }

    // ---- what a tap on this phone does, shown at once, before the list has answered ----

    private Item find(String key) {
        for (Item item : items) if (item.key.equals(key)) return item;
        return null;
    }

    /** The first task that could be started, as the one to show next; or all clear. */
    private WidgetState showingNext(List<Item> list, int inboxCount) {
        for (Item item : list) {
            if (item.startable) return new WidgetState(Mode.NEXT, item.key, item.ref, item.title, item.detail, 0, fetchedAt, inboxCount, problem, refused, list, categories, waiting);
        }
        return new WidgetState(mode == Mode.UNKNOWN ? Mode.UNKNOWN : Mode.CLEAR, "", "", "", "", 0, fetchedAt, inboxCount, problem, refused, list, categories, waiting);
    }

    /** A task ticked off: it leaves the list, and its timer (if it had one) stops. */
    WidgetState afterDone(String key) {
        List<Item> left = new ArrayList<>();
        for (Item item : items) if (!item.key.equals(key)) left.add(item);
        if (mode == Mode.RUNNING && !taskKey.equals(key)) {
            return new WidgetState(mode, taskKey, ref, title, detail, seconds, fetchedAt, inbox, problem, refused, left, categories, waiting);
        }
        return showingNext(left, inbox);
    }

    /** The timer started on a task: it counts from this moment. */
    WidgetState afterStart(String key, long now) {
        Item item = find(key);
        String itemRef = item != null ? item.ref : key.equals(taskKey) ? ref : "";
        String itemTitle = item != null ? item.title : key.equals(taskKey) ? title : "";
        String itemDetail = item != null ? item.detail : key.equals(taskKey) ? detail : "";
        return new WidgetState(Mode.RUNNING, key, itemRef, itemTitle, itemDetail, 0, now, inbox, problem, refused, items, categories, waiting);
    }

    /** The timer stopped: back to showing what is next. */
    WidgetState afterStop() {
        if (mode != Mode.RUNNING) return this;
        WidgetState next = showingNext(new ArrayList<>(items), inbox);
        if (next.mode == Mode.NEXT) return next;
        // Nothing else on the list: the task that was being timed is still the one to do.
        return new WidgetState(Mode.NEXT, taskKey, ref, title, detail, 0, fetchedAt, inbox, problem, refused, items, categories, waiting);
    }

    /** A task added here. Filed under Now or Soon it joins the list; anything else waits in the Inbox. */
    WidgetState afterAdd(String key, String newTitle, String category, String urgency) {
        boolean listed = category != null && ("now".equals(urgency) || "soon".equals(urgency));
        if (!listed) {
            boolean sorted = category != null && urgency != null; // filed under Later or Someday: on the list, but not shown here
            return new WidgetState(mode, taskKey, ref, title, detail, seconds, fetchedAt, sorted ? inbox : inbox + 1, problem, refused, items, categories, waiting);
        }
        List<Item> more = new ArrayList<>();
        Item added = new Item(key, "", newTitle, urgency, category, true);
        boolean placed = false;
        for (Item item : items) {
            // Now comes before Soon; within a group the new task goes last.
            if (!placed && "now".equals(urgency) && "soon".equals(item.group)) {
                more.add(added);
                placed = true;
            }
            more.add(item);
        }
        if (!placed) more.add(added);
        if (mode == Mode.RUNNING || mode == Mode.NEXT) {
            return new WidgetState(mode, taskKey, ref, title, detail, seconds, fetchedAt, inbox, problem, refused, more, categories, waiting);
        }
        return new WidgetState(Mode.NEXT, key, "", newTitle, category, 0, fetchedAt, inbox, problem, refused, more, categories, waiting);
    }

    boolean hasTask() {
        return mode == Mode.RUNNING || mode == Mode.NEXT;
    }

    /** How long the timer has run by now: what the list said, plus the time since it said so. */
    long elapsedMillis(long nowWallClock) {
        if (mode != Mode.RUNNING) return 0;
        return seconds * 1000 + Math.max(0, nowWallClock - fetchedAt);
    }

    String label() {
        switch (mode) {
            case RUNNING: return "WORKING ON";
            case NEXT: return "UP NEXT";
            case CLEAR: return "ALL CLEAR";
            default: return "TODO";
        }
    }

    String headline() {
        if (hasTask()) return title;
        if (mode == Mode.CLEAR) return "Nothing in Now or Soon";
        return problem != null ? "Can't reach your list" : "Loading your list…";
    }

    /** What to say about the connection, or null when there is nothing to say. */
    String notice() {
        if (waiting > 0) return (waiting == 1 ? "1 change" : waiting + " changes") + " saved here, to send later";
        if (problem != null) return mode == Mode.UNKNOWN ? problem : "Not updated: " + problem;
        if (refused != null) return "Not saved: " + refused;
        return null;
    }

    /** The small line under the title. Anything about the connection is always explained here. */
    String subline() {
        String notice = notice();
        if (notice != null) return notice;
        if (mode == Mode.CLEAR) return inbox > 0 ? inbox + " in the Inbox to sort" : "Enjoy it";
        return detail;
    }

    /** The line at the top of the list widget: how much is on the list, or what is wrong. */
    String summary() {
        String notice = notice();
        if (notice != null) return notice;
        if (mode == Mode.UNKNOWN) return "Loading your list…";
        int now = 0;
        for (Item item : items) if ("now".equals(item.group)) now++;
        int soon = items.size() - now;
        if (items.isEmpty()) return inbox > 0 ? inbox + " in the Inbox to sort" : "Nothing in Now or Soon";
        return now + " now · " + soon + " soon" + (inbox > 0 ? " · " + inbox + " in the Inbox" : "");
    }

    /** "Stop" while timing, "Start" for the next task, nothing otherwise. */
    String primaryLabel() {
        if (mode == Mode.RUNNING) return "Stop";
        if (mode == Mode.NEXT) return "Start";
        return null;
    }

    // ---- kept between refreshes, so the widgets survive the app being closed ----

    String toJson() {
        try {
            JSONArray list = new JSONArray();
            for (Item item : items) {
                list.put(new JSONObject().put("key", item.key).put("ref", item.ref).put("title", item.title).put("group", item.group).put("detail", item.detail).put("startable", item.startable));
            }
            return new JSONObject()
                    .put("mode", mode.name()).put("taskKey", taskKey).put("ref", ref).put("title", title).put("detail", detail)
                    .put("seconds", seconds).put("fetchedAt", fetchedAt).put("inbox", inbox)
                    .put("problem", problem == null ? JSONObject.NULL : problem)
                    .put("refused", refused == null ? JSONObject.NULL : refused)
                    .put("items", list).put("categories", new JSONArray(categories)).put("waiting", waiting)
                    .toString();
        } catch (JSONException e) {
            return "{}";
        }
    }

    static WidgetState fromJson(String json) {
        if (json == null || json.isEmpty()) return unknown();
        try {
            JSONObject o = new JSONObject(json);
            List<Item> items = new ArrayList<>();
            JSONArray list = o.optJSONArray("items");
            for (int i = 0; list != null && i < list.length(); i++) {
                JSONObject item = list.getJSONObject(i);
                items.add(new Item(item.optString("key"), item.optString("ref"), item.optString("title"), item.optString("group", "soon"), item.optString("detail"), item.optBoolean("startable", true)));
            }
            List<String> categories = new ArrayList<>();
            JSONArray names = o.optJSONArray("categories");
            for (int i = 0; names != null && i < names.length(); i++) categories.add(names.getString(i));
            // Version 1.0 kept the task as a number under "taskId".
            String key = o.has("taskKey") ? o.optString("taskKey") : o.optInt("taskId") > 0 ? String.valueOf(o.optInt("taskId")) : "";
            return new WidgetState(Mode.valueOf(o.optString("mode", "UNKNOWN")), key, o.optString("ref"), o.optString("title"), o.optString("detail"),
                    o.optLong("seconds"), o.optLong("fetchedAt"), o.optInt("inbox"), o.isNull("problem") ? null : o.optString("problem"), o.isNull("refused") ? null : o.optString("refused"), items, categories, o.optInt("waiting"));
        } catch (JSONException | IllegalArgumentException e) {
            return unknown();
        }
    }
}
