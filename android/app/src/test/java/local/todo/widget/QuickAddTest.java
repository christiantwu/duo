package local.todo.widget;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;

public class QuickAddTest {
    private static final List<String> CATEGORIES = Arrays.asList("Work", "Personal", "Workshop");

    @Test
    public void plainTextIsJustATitleForTheInbox() {
        QuickAdd typed = QuickAdd.parse("  Call   the bank ", CATEGORIES);
        assertEquals("Call the bank", typed.title);
        assertNull(typed.category);
        assertNull(typed.urgency);
        assertEquals("the Inbox", typed.destination());
    }

    @Test
    public void aCategoryAndAnUrgencyFileItStraightAway() {
        QuickAdd typed = QuickAdd.parse("Sign the lease #pers !now", CATEGORIES);
        assertEquals("Sign the lease", typed.title);
        assertEquals("Personal", typed.category);
        assertEquals("now", typed.urgency);
        assertEquals("Now · Personal", typed.destination());
    }

    @Test
    public void anExactCategoryNameBeatsALongerOneThatStartsTheSame() {
        assertEquals("Work", QuickAdd.parse("x #work", CATEGORIES).category);
        assertEquals("Workshop", QuickAdd.parse("x #works", CATEGORIES).category);
        assertEquals("Work", QuickAdd.parse("x #wo", CATEGORIES).category);
    }

    @Test
    public void onlyOneOfTheTwoStillLeavesItInTheInbox() {
        assertEquals("the Inbox, under Work", QuickAdd.parse("x #work", CATEGORIES).destination());
        assertEquals("the Inbox, marked Soon", QuickAdd.parse("x !soon", CATEGORIES).destination());
    }

    @Test
    public void wordsThatOnlyLookLikeShortcutsStayInTheTitle() {
        QuickAdd typed = QuickAdd.parse("Pay invoice #4471 !important # !", CATEGORIES);
        assertEquals("Pay invoice #4471 !important # !", typed.title);
        assertNull(typed.category);
        assertEquals("with no categories known yet, #work is kept as typed", "x #work", QuickAdd.parse("x #work", Collections.emptyList()).title);
        assertEquals("", QuickAdd.parse("   ", CATEGORIES).title);
    }
}
