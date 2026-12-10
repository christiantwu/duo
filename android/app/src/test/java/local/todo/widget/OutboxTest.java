package local.todo.widget;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class OutboxTest {
    @Test
    public void aChangeCarriesItsOwnIdAndTheTimeItWasMade() throws Exception {
        JSONObject op = Outbox.op("PATCH", "/tasks/12", Outbox.body("status", "done"), 1_765_224_000_000L);
        assertTrue("an id the list accepts", op.getString("id").matches("[\\w-]{8,64}"));
        assertEquals("2025-12-08T20:00:00.000Z", op.getString("at"));
        assertEquals("PATCH", op.getString("method"));
        assertEquals("/tasks/12", op.getString("path"));
        assertEquals("done", op.getJSONObject("body").getString("status"));
        assertNotEquals(op.getString("id"), Outbox.op("POST", "/timer/stop", null, 1).getString("id"));
        assertTrue(Outbox.op("POST", "/timer/stop", null, 1).isNull("body"));
    }

    @Test
    public void aTaskIsNamedByItsNumberOrByItsStandInName() {
        assertEquals(12, Outbox.taskValue("12"));
        assertEquals("tmp-abc", Outbox.taskValue("tmp-abc"));
    }

    @Test
    public void whatTheListReportsOnLeavesTheQueueAndTheRestStays() throws Exception {
        JSONArray queue = new JSONArray();
        JSONObject a = Outbox.op("PATCH", "/tasks/12", Outbox.body("status", "done"), 1);
        JSONObject b = Outbox.op("POST", "/timer/stop", null, 2);
        JSONObject c = Outbox.op("POST", "/tasks", Outbox.body("title", "Made while sending"), 3);
        queue.put(a).put(b);
        assertEquals(2, new JSONObject(Outbox.request(queue)).getJSONArray("ops").length());

        String answer = "{\"results\":[{\"id\":\"" + a.getString("id") + "\",\"status\":200},{\"id\":\"" + b.getString("id") + "\",\"status\":404,\"error\":\"No task T-99.\"}],\"state\":{}}";
        queue.put(c); // tapped while the first two were on their way
        JSONArray left = Outbox.afterSync(queue, answer);
        assertEquals(1, left.length());
        assertEquals(c.getString("id"), left.getJSONObject(0).getString("id"));
        assertEquals("a refusal is reported in the list's own words", "No task T-99.", Outbox.refusal(answer));
        assertNull(Outbox.refusal("{\"results\":[{\"id\":\"x\",\"status\":200}]}"));

        JSONArray dropped = Outbox.afterDropping(queue, new JSONArray().put(a).put(b));
        assertEquals(1, dropped.length());
    }

    @Test
    public void aDamagedQueueReadsAsEmptyRatherThanCrashing() {
        assertEquals(0, Outbox.parse(null).length());
        assertEquals(0, Outbox.parse("not json").length());
        assertEquals(1, Outbox.parse("[{\"id\":\"x\"}]").length());
    }
}
