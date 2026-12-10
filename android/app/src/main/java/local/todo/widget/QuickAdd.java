package local.todo.widget;

import java.util.List;
import java.util.Locale;

/**
 * Reads what was typed into the widget's add box, with the same shortcuts as the app:
 * "#work" files the task under a category and "!soon" gives it an urgency. Plain Java.
 */
final class QuickAdd {
    final String title;
    /** The category's full name, or null. */
    final String category;
    /** now, soon, later or someday, or null. */
    final String urgency;

    private QuickAdd(String title, String category, String urgency) {
        this.title = title;
        this.category = category;
        this.urgency = urgency;
    }

    static QuickAdd parse(String text, List<String> categories) {
        StringBuilder title = new StringBuilder();
        String category = null;
        String urgency = null;
        for (String word : text.trim().split("\\s+")) {
            if (word.isEmpty()) continue;
            String tag = word.substring(1).toLowerCase(Locale.US);
            if (word.charAt(0) == '#' && !tag.isEmpty()) {
                String match = null;
                for (String name : categories) {
                    String lower = name.toLowerCase(Locale.US);
                    if (lower.equals(tag)) { match = name; break; }
                    if (match == null && lower.startsWith(tag)) match = name;
                }
                if (match != null) { category = match; continue; }
            }
            if (word.charAt(0) == '!' && (tag.equals("now") || tag.equals("soon") || tag.equals("later") || tag.equals("someday"))) { urgency = tag; continue; }
            if (title.length() > 0) title.append(' ');
            title.append(word);
        }
        return new QuickAdd(title.toString(), category, urgency);
    }

    /** Where the task ends up, in a few words, for the confirmation. A task needs both to leave the Inbox. */
    String destination() {
        if (category != null && urgency != null) return word(urgency) + " · " + category;
        if (category != null) return "the Inbox, under " + category;
        if (urgency != null) return "the Inbox, marked " + word(urgency);
        return "the Inbox";
    }

    private static String word(String urgency) {
        return Character.toUpperCase(urgency.charAt(0)) + urgency.substring(1);
    }
}
