package local.todo.widget;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class WidgetStateTest {
    private static final String RUNNING = "{\"timer\":{\"task_id\":12,\"ref\":\"T-12\",\"title\":\"Write the bid\",\"seconds\":420,\"detail\":\"Work · overdue\"},\"next\":null,\"counts\":{\"now\":2,\"soon\":1,\"inbox\":3}}";
    private static final String NEXT = "{\"timer\":null,\"next\":{\"task_id\":7,\"ref\":\"T-7\",\"title\":\"Call the bank\",\"detail\":\"Work\"},\"counts\":{\"now\":1,\"soon\":0,\"inbox\":0}}";
    private static final String CLEAR = "{\"timer\":null,\"next\":null,\"counts\":{\"now\":0,\"soon\":0,\"inbox\":2}}";

    @Test
    public void aRunningTimerShowsTheTaskAndOffersStop() throws Exception {
        WidgetState state = WidgetState.parse(RUNNING, 1_000_000);
        assertEquals(WidgetState.Mode.RUNNING, state.mode);
        assertEquals("12", state.taskKey);
        assertEquals("WORKING ON", state.label());
        assertEquals("Write the bid", state.headline());
        assertEquals("Work · overdue", state.subline());
        assertEquals("Stop", state.primaryLabel());
        assertTrue(state.hasTask());
    }

    @Test
    public void theClockCountsOnFromWhatTheListSaid() throws Exception {
        WidgetState state = WidgetState.parse(RUNNING, 1_000_000);
        assertEquals(420_000, state.elapsedMillis(1_000_000));
        assertEquals(420_000 + 90_000, state.elapsedMillis(1_090_000));
        assertEquals("a phone clock that jumped back must not shorten the time", 420_000, state.elapsedMillis(900_000));
        assertEquals(0, WidgetState.parse(NEXT, 1_000_000).elapsedMillis(2_000_000));
    }

    @Test
    public void withNoTimerItShowsTheNextTaskAndOffersStart() throws Exception {
        WidgetState state = WidgetState.parse(NEXT, 5);
        assertEquals(WidgetState.Mode.NEXT, state.mode);
        assertEquals("UP NEXT", state.label());
        assertEquals("Call the bank", state.headline());
        assertEquals("Start", state.primaryLabel());
        assertEquals("7", state.taskKey);
    }

    @Test
    public void withNothingPressingItSaysSoAndMentionsTheInbox() throws Exception {
        WidgetState state = WidgetState.parse(CLEAR, 5);
        assertEquals("ALL CLEAR", state.label());
        assertEquals("Nothing in Now or Soon", state.headline());
        assertEquals("2 in the Inbox to sort", state.subline());
        assertNull(state.primaryLabel());
        assertFalse(state.hasTask());
    }

    @Test
    public void aFailedRefreshKeepsTheLastKnownTaskAndExplains() throws Exception {
        WidgetState stale = WidgetState.parse(RUNNING, 1_000_000).withProblem("is Tailscale on?");
        assertEquals("Write the bid", stale.headline());
        assertEquals("Not updated: is Tailscale on?", stale.subline());
        assertEquals("Stop", stale.primaryLabel());
        assertEquals("the clock keeps counting while out of reach", 480_000, stale.elapsedMillis(1_060_000));

        WidgetState never = WidgetState.unknown().withProblem("is Tailscale on?");
        assertEquals("Can't reach your list", never.headline());
        assertEquals("is Tailscale on?", never.subline());
        assertNull(never.primaryLabel());
    }

    @Test
    public void stateSurvivesBeingSavedAndReadBack() throws Exception {
        WidgetState saved = WidgetState.fromJson(WidgetState.parse(RUNNING, 1_000_000).withProblem("is Tailscale on?").toJson());
        assertEquals(WidgetState.Mode.RUNNING, saved.mode);
        assertEquals("12", saved.taskKey);
        assertEquals("T-12", saved.ref);
        assertEquals(420, saved.seconds);
        assertEquals(1_000_000, saved.fetchedAt);
        assertEquals("is Tailscale on?", saved.problem);
        assertNull(WidgetState.fromJson(WidgetState.parse(NEXT, 5).toJson()).problem);
        assertEquals(WidgetState.Mode.UNKNOWN, WidgetState.fromJson("not json").mode);
        assertEquals(WidgetState.Mode.UNKNOWN, WidgetState.fromJson(null).mode);
    }

    // ---- the list, and what a tap shows before the list has answered ----

    private static final String LIST = "{\"timer\":null,\"next\":{\"task_id\":7,\"ref\":\"T-7\",\"title\":\"Call the bank\",\"detail\":\"Work\"},\"counts\":{\"now\":2,\"soon\":1,\"inbox\":1},"
            + "\"list\":[{\"task_id\":7,\"ref\":\"T-7\",\"title\":\"Call the bank\",\"group\":\"now\",\"detail\":\"Work\",\"startable\":true},"
            + "{\"task_id\":9,\"ref\":\"T-9\",\"title\":\"Order the lumber\",\"group\":\"now\",\"detail\":\"Work · from tomorrow\",\"startable\":false},"
            + "{\"task_id\":4,\"ref\":\"T-4\",\"title\":\"Book the dentist\",\"group\":\"soon\",\"detail\":\"Personal\",\"startable\":true}],"
            + "\"categories\":[\"Work\",\"Personal\"]}";

    @Test
    public void theListIsReadInOrderWithItsCategories() throws Exception {
        WidgetState state = WidgetState.parse(LIST, 5);
        assertEquals(3, state.items.size());
        assertEquals("7", state.items.get(0).key);
        assertEquals("soon", state.items.get(2).group);
        assertFalse(state.items.get(1).startable);
        assertEquals(java.util.Arrays.asList("Work", "Personal"), state.categories);
        assertEquals("2 now · 1 soon · 1 in the Inbox", state.summary());
        assertEquals("an older answer with no list still reads", 0, WidgetState.parse(NEXT, 5).items.size());
    }

    @Test
    public void tickingATaskRemovesItAndMovesOnToTheNextStartableOne() throws Exception {
        WidgetState state = WidgetState.parse(LIST, 5).afterDone("7");
        assertEquals(2, state.items.size());
        assertEquals(WidgetState.Mode.NEXT, state.mode);
        assertEquals("the task that cannot be started yet is passed over", "4", state.taskKey);
        assertEquals("Book the dentist", state.headline());

        WidgetState other = WidgetState.parse(LIST, 5).afterDone("4");
        assertEquals("ticking another task leaves the next one alone", "7", other.taskKey);

        WidgetState none = WidgetState.parse(LIST, 5).afterDone("7").afterDone("4").afterDone("9");
        assertEquals(WidgetState.Mode.CLEAR, none.mode);
        assertEquals("1 in the Inbox to sort", none.subline());
    }

    @Test
    public void startingATimerCountsFromTheTapAndStoppingGoesBackToWhatIsNext() throws Exception {
        WidgetState timing = WidgetState.parse(LIST, 5).afterStart("4", 1_000_000);
        assertEquals(WidgetState.Mode.RUNNING, timing.mode);
        assertEquals("Book the dentist", timing.headline());
        assertEquals("T-4", timing.ref);
        assertEquals(0, timing.elapsedMillis(1_000_000));
        assertEquals(30_000, timing.elapsedMillis(1_030_000));
        assertEquals("the list itself is unchanged", 3, timing.items.size());

        WidgetState stopped = timing.afterStop();
        assertEquals(WidgetState.Mode.NEXT, stopped.mode);
        assertEquals("7", stopped.taskKey);

        WidgetState done = timing.afterDone("4");
        assertEquals("finishing the task being timed stops its clock", WidgetState.Mode.NEXT, done.mode);
        assertEquals("7", done.taskKey);

        WidgetState elsewhere = timing.afterDone("7");
        assertEquals("finishing another task leaves the clock running", WidgetState.Mode.RUNNING, elsewhere.mode);
        assertEquals("4", elsewhere.taskKey);
    }

    @Test
    public void stoppingATimerOnATaskThatIsNotListedKeepsThatTaskInView() throws Exception {
        WidgetState stopped = WidgetState.parse(RUNNING, 1_000_000).afterStop();
        assertEquals(WidgetState.Mode.NEXT, stopped.mode);
        assertEquals("12", stopped.taskKey);
        assertEquals("Start", stopped.primaryLabel());
    }

    @Test
    public void anAddedTaskJoinsTheListOnlyWhenFiledUnderNowOrSoon() throws Exception {
        WidgetState base = WidgetState.parse(LIST, 5);
        WidgetState inbox = base.afterAdd("tmp-a", "Buy stamps", null, null);
        assertEquals(3, inbox.items.size());
        assertEquals(2, inbox.inbox);
        assertEquals("a category alone still leaves it in the Inbox", 2, base.afterAdd("tmp-a", "Buy stamps", "Work", null).inbox);

        WidgetState now = base.afterAdd("tmp-b", "Sign the lease", "Work", "now");
        assertEquals(4, now.items.size());
        assertEquals("it goes at the end of Now, ahead of Soon", "tmp-b", now.items.get(2).key);
        assertEquals(1, now.inbox);

        WidgetState soon = base.afterAdd("tmp-c", "Water the plants", "Personal", "soon");
        assertEquals("tmp-c", soon.items.get(3).key);

        WidgetState later = base.afterAdd("tmp-d", "Clean the gutters", "Personal", "later");
        assertEquals("filed under Later: on the list, but not shown here", 3, later.items.size());
        assertEquals(1, later.inbox);

        WidgetState first = WidgetState.parse(CLEAR, 5).afterAdd("tmp-e", "Sign the lease", "Work", "now");
        assertEquals("with nothing else to do, the new task is up next", WidgetState.Mode.NEXT, first.mode);
        assertEquals("tmp-e", first.taskKey);
    }

    @Test
    public void changesWaitingToBeSentAreSaidPlainly() throws Exception {
        WidgetState state = WidgetState.parse(LIST, 5).afterDone("7").withProblem("is Tailscale on?").withWaiting(1);
        assertEquals("1 change saved here, to send later", state.subline());
        assertEquals("1 change saved here, to send later", state.summary());
        assertEquals("3 changes saved here, to send later", state.withWaiting(3).summary());
        assertEquals("Not updated: is Tailscale on?", state.withWaiting(0).summary());
        assertEquals("Not saved: That task is gone.", WidgetState.parse(LIST, 5).withRefused("That task is gone.").summary());
    }

    @Test
    public void theListAndTheQueueCountSurviveBeingSavedAndReadBack() throws Exception {
        WidgetState saved = WidgetState.fromJson(WidgetState.parse(LIST, 5).afterAdd("tmp-b", "Sign the lease", "Work", "now").withWaiting(2).withRefused("no").toJson());
        assertEquals(4, saved.items.size());
        assertEquals("tmp-b", saved.items.get(2).key);
        assertFalse(saved.items.get(1).startable);
        assertEquals(2, saved.waiting);
        assertEquals("no", saved.refused);
        assertEquals(java.util.Arrays.asList("Work", "Personal"), saved.categories);
        WidgetState old = WidgetState.fromJson("{\"mode\":\"NEXT\",\"taskId\":7,\"ref\":\"T-7\",\"title\":\"Call the bank\"}");
        assertEquals("what version 1.0 saved is still understood", "7", old.taskKey);
    }
}
