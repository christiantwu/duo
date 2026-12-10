// Sample tasks for the demo list, so the designs can be judged with realistic content without
// touching the real list. Dates are relative to today.
import { addDays } from './store.js';

export function seedDemo(store) {
  const today = store.today();
  const day = (offset) => addDays(today, offset);
  const add = (input, actor = 'you') => store.addTask(input, actor);

  // Now
  add({ title: 'Call the bank about the wire transfer limit', category: 'Work', urgency: 'now' });
  const insurance = add({ title: 'Send signed insurance renewal back to the broker', category: 'Work', urgency: 'soon', due_date: day(0), notes: 'Renewal packet is in the inbox from Tuesday. Needs a signature on pages 3 and 7.' });
  add({ title: 'Approve Friday payroll', category: 'Work', urgency: 'soon', due_date: day(-1) });
  add({ title: 'Pick up prescription', category: 'Personal', urgency: 'now' });
  add({ title: 'Reply to the school about the field trip form', category: 'Personal', urgency: 'later', due_date: day(0) });

  // Soon
  const quotes = add({ title: 'Get three quotes for the truck tires', category: 'Work', urgency: 'soon', owner: 'agent', notes: 'Four all-terrain tires for the half-ton. Need installed price and earliest appointment.' });
  add({ title: 'Review the subcontractor agreement draft', category: 'Work', urgency: 'soon', due_date: day(3) });
  add({ title: 'Order safety glasses and gloves for the crew', category: 'Work', urgency: 'soon' });
  add({ title: 'Book dentist appointment', category: 'Personal', urgency: 'soon' });
  add({ title: 'Renew car registration', category: 'Personal', urgency: 'soon', due_date: day(6) });
  add({ title: 'Plan the menu for Saturday dinner', category: 'Personal', urgency: 'soon', due_date: day(4) });

  // Later
  add({ title: 'Update the company capability statement', category: 'Work', urgency: 'later' });
  add({ title: 'Compare fuel card programs', category: 'Work', urgency: 'later', owner: 'agent' });
  add({ title: 'Start year-end tax document checklist', category: 'Work', urgency: 'later', not_before: day(12) });
  add({ title: 'Clean out the garage shelves', category: 'Personal', urgency: 'later' });
  add({ title: 'Back up family photos to the new drive', category: 'Personal', urgency: 'later' });

  // Someday
  add({ title: 'Look into a second work trailer', category: 'Work', urgency: 'someday' });
  add({ title: 'Learn to make sourdough', category: 'Personal', urgency: 'someday' });
  add({ title: 'Plan a weekend at the coast', category: 'Personal', urgency: 'someday' });

  // Waiting
  add({ title: 'Certificate of insurance for the new project', category: 'Work', urgency: 'soon', waiting_on: 'broker to issue the certificate', due_date: day(2) });
  add({ title: 'Refund for the returned ladder', category: 'Work', urgency: 'later', waiting_on: 'supplier credit memo' });
  add({ title: 'Passport renewal', category: 'Personal', urgency: 'later', waiting_on: 'State Department processing' });

  // A chain: each step waits for the one before it, so only the first shows on the list.
  store.addChain(
    ['Return the signed contract to the builder', 'Request the certificate of insurance for the job', 'Add the job to the project list'],
    { category: 'Work', urgency: 'soon', due_date: day(9) },
  );
  const paint = add({ title: 'Choose paint colors for the hallway', category: 'Personal', urgency: 'later' });
  add({ title: 'Buy paint and rollers', category: 'Personal', urgency: 'later', blocked_by: [paint.id] });

  // Inbox: captured but not sorted yet
  add({ title: 'Ask the accountant about equipment depreciation' });
  add({ title: 'Gift idea for the anniversary' });
  add({ title: 'Check whether the shop compressor is still under warranty', category: 'Work' }, 'claude (laptop)');

  // A little agent history, so the activity log and Undo have something to show.
  store.addComment(quotes.id, 'Two quotes in so far: $1,140 and $1,215 installed. Waiting on the third shop to call back.', 'claude (laptop)');
  store.updateTask(insurance.id, { urgency: 'now' }, 'claude (laptop)', { comment: 'Broker says coverage lapses if this is not back today.' });

  // Some time already tracked, so totals and the week summary have something to show.
  store.addTimeEntry(quotes.id, { minutes: 35, who: 'claude (laptop)', source: 'agent', note: 'Called two tire shops' });
  store.addTimeEntry(quotes.id, { minutes: 20, note: 'Looked up tire sizes' });
  store.addTimeEntry(insurance.id, { minutes: 50, date: day(-1), note: 'Read the renewal terms' });
  store.addTimeEntry(insurance.id, { minutes: 25 });

  // Done
  const done = add({ title: 'Pay the quarterly business license fee', category: 'Work', urgency: 'now' });
  store.updateTask(done.id, { status: 'done' });
  const done2 = add({ title: 'Schedule furnace service', category: 'Personal', urgency: 'soon' });
  store.updateTask(done2.id, { status: 'done' }, 'claude (laptop)', { comment: 'Booked for Thursday 9am; confirmation is in your email.' });
}

export function resetDemo(store) {
  store.db.exec("DELETE FROM task_links; DELETE FROM time_entries; DELETE FROM activity; DELETE FROM tasks; DELETE FROM sqlite_sequence WHERE name IN ('tasks','activity','time_entries'); DELETE FROM settings;");
  seedDemo(store);
  store.emit();
}
