package local.todo.widget;

import android.app.Activity;
import android.content.Context;
import android.os.Bundle;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.TextView;
import android.widget.Toast;

/**
 * The small box the widgets' + opens: type a task, press Add. The task is written down on the
 * phone at once and sent to the list as soon as the list is in reach.
 */
public class AddActivity extends Activity {
    private EditText text;
    private TextView hint;
    private WidgetState state;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.add);
        getWindow().setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.WRAP_CONTENT);
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE | WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        state = Core.cached(this);
        text = findViewById(R.id.add_text);
        hint = findViewById(R.id.add_hint);
        text.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {}

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {}

            @Override
            public void afterTextChanged(Editable s) {
                showWhere();
            }
        });
        text.setOnEditorActionListener((view, action, event) -> {
            if (action != EditorInfo.IME_ACTION_DONE) return false;
            add();
            return true;
        });
        findViewById(R.id.add_ok).setOnClickListener((view) -> add());
        findViewById(R.id.add_cancel).setOnClickListener((view) -> finish());
        text.requestFocus();
        showWhere();
    }

    private QuickAdd typed() {
        return QuickAdd.parse(text.getText().toString(), state.categories);
    }

    private void showWhere() {
        QuickAdd typed = typed();
        if (typed.category == null && typed.urgency == null) {
            hint.setText(state.categories.isEmpty()
                    ? "Goes to your Inbox, to sort later."
                    : "Goes to your Inbox. To file it now, add a category and an urgency, like #" + state.categories.get(0).toLowerCase().split("\\s+")[0] + " !soon");
        } else {
            hint.setText("Goes to " + typed.destination() + ".");
        }
    }

    private void add() {
        QuickAdd typed = typed();
        if (typed.title.isEmpty()) {
            Toast.makeText(this, "Type the task first.", Toast.LENGTH_SHORT).show();
            return;
        }
        Context app = getApplicationContext();
        Core.apply(app, Core.ACTION_ADD, "", typed);
        // The sending happens in the background and outlives this box.
        sendBroadcast(Actions.intent(app, Core.ACTION_REFRESH, ""));
        Toast.makeText(app, "Added to " + typed.destination() + ".", Toast.LENGTH_SHORT).show();
        finish();
    }
}
