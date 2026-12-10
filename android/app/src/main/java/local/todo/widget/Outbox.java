package local.todo.widget;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.TimeZone;
import java.util.UUID;

/**
 * Changes made on this phone, waiting to reach the list. Each is the request the list will be
 * sent, with an id of its own and the time it was made. The list applies each id once, so a
 * change that is sent twice (because the answer never arrived) is harmless. Plain Java.
 */
final class Outbox {
    private Outbox() {}

    static String isoTime(long millis) {
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        format.setTimeZone(TimeZone.getTimeZone("UTC"));
        return format.format(new Date(millis));
    }

    /** One change, as the list's /api/sync expects it. */
    static JSONObject op(String method, String path, JSONObject body, long now) {
        try {
            return new JSONObject().put("id", UUID.randomUUID().toString()).put("at", isoTime(now)).put("method", method).put("path", path)
                    .put("body", body == null ? JSONObject.NULL : body);
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    static JSONObject body(String key, Object value) {
        try {
            return new JSONObject().put(key, value);
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    /** A task key as the list wants it inside a request: a number, or the stand-in name as text. */
    static Object taskValue(String key) {
        return key.matches("\\d+") ? (Object) Integer.valueOf(key) : key;
    }

    static JSONArray parse(String json) {
        try {
            return json == null || json.isEmpty() ? new JSONArray() : new JSONArray(json);
        } catch (JSONException e) {
            return new JSONArray();
        }
    }

    /** The request body for /api/sync. */
    static String request(JSONArray queue) {
        try {
            return new JSONObject().put("ops", queue).toString();
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    /**
     * What is still waiting after the list has answered: every change it reports on is finished
     * with, whether it was applied, had already been applied, or was refused for good.
     */
    static JSONArray afterSync(JSONArray queue, String answer) throws JSONException {
        JSONArray results = new JSONObject(answer).getJSONArray("results");
        Set<String> settled = new HashSet<>();
        for (int i = 0; i < results.length(); i++) settled.add(results.getJSONObject(i).optString("id"));
        JSONArray left = new JSONArray();
        for (int i = 0; i < queue.length(); i++) {
            JSONObject op = queue.getJSONObject(i);
            if (!settled.contains(op.optString("id"))) left.put(op);
        }
        return left;
    }

    /** The list's reason for refusing a change, if it refused any; the last one if several. Or null. */
    static String refusal(String answer) throws JSONException {
        JSONArray results = new JSONObject(answer).getJSONArray("results");
        String reason = null;
        for (int i = 0; i < results.length(); i++) {
            JSONObject result = results.getJSONObject(i);
            if (result.optInt("status") >= 400 && !result.optString("error").isEmpty()) reason = result.optString("error");
        }
        return reason;
    }

    /** The queue without the changes in `dropped` (matched by id). */
    static JSONArray afterDropping(JSONArray queue, JSONArray dropped) {
        Set<String> gone = new HashSet<>();
        for (int i = 0; i < dropped.length(); i++) gone.add(dropped.optJSONObject(i).optString("id"));
        JSONArray left = new JSONArray();
        for (int i = 0; i < queue.length(); i++) {
            JSONObject op = queue.optJSONObject(i);
            if (op != null && !gone.contains(op.optString("id"))) left.put(op);
        }
        return left;
    }
}
