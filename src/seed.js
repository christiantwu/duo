// Sample tasks for the demo list, so the designs can be judged with realistic content without
// touching the real list. Dates are relative to today.
import { addDays } from './store.js';
import { hashPin } from './proof.js';

// The sample list has a locked question to try, so it has a PIN too, and says so on its page.
// It guards nothing, so its hash is made quickly, once, and reused each time the list is reset.
export const SAMPLE_PIN = '246810';
let sample = null;
export const sampleLock = () => (sample ??= hashPin(SAMPLE_PIN, { N: 2 ** 10, r: 8, p: 1 }));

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
  const gear = add({ title: 'Order safety glasses and gloves for the crew', category: 'Work', urgency: 'soon' });
  const dentist = add({ title: 'Book dentist appointment', category: 'Personal', urgency: 'soon' });
  const registration = add({ title: 'Renew car registration', category: 'Personal', urgency: 'soon', due_date: day(6) });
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

  // Questions from agents, a few of each kind, so the "Needs you" cards can be tried safely.
  // "Your decision": a choice that is the owner's to make.
  store.askOwner(quotes.id, {
    kind: 'choice',
    question: 'Which tire quote should I book?',
    detail: 'Four all-terrain tires for the half-ton, installed, tax included. All three shops have them in stock.',
    options: [
      { id: 'main-street', label: 'Main Street Tire · $1,140', description: 'Earliest appointment Thursday 8 am' },
      { id: 'valley', label: 'Valley Tire · $1,215', description: 'Can do it tomorrow, includes alignment check' },
      { id: 'northside', label: 'Northside Auto · $1,290', description: 'Same-day, road hazard warranty included' },
    ],
    recommended: 'main-street',
  }, 'claude (laptop)');
  store.askOwner(dentist.id, {
    kind: 'choice',
    question: 'Which dentist appointment works for you?',
    detail: 'The office has two openings in the next two weeks. Both are with your usual hygienist.',
    options: [
      { id: 'tue', label: 'Tuesday 8:00 am' },
      { id: 'thu', label: 'Thursday 4:30 pm' },
      { id: 'neither', label: 'Neither', description: 'I will ask for later dates' },
    ],
  }, 'claude (laptop)');
  // "Ready for your OK": work an agent is ready to do.
  store.askOwner(gear.id, {
    kind: 'approve',
    question: 'Order 12 safety glasses and 12 pairs of gloves?',
    detail: 'Same supplier and sizes as the last order. $186.40 with shipping, arriving Friday. I will place the order and put the receipt in the notes.',
    options: [{ id: 'approve', label: 'Approve' }, { id: 'not-yet', label: 'Not yet' }],
    recommended: 'approve',
    can_stand: true,
  }, 'claude (laptop)');
  store.askOwner(registration.id, {
    kind: 'approve',
    question: 'Fill in the registration renewal for you to review?',
    detail: 'I have the plate number and last year\'s form. I will fill in the new one and stop before anything is paid or submitted.',
    options: [{ id: 'go', label: 'Go ahead' }, { id: 'mine', label: 'I will do it myself' }],
    can_stand: true,
  }, 'claude (laptop)');
  // A locked one: the step that sends something out, with the exact thing spelled out.
  store.askOwner(insurance.id, {
    kind: 'approve',
    question: 'Send the signed renewal to the broker?',
    detail: 'To: the broker\'s renewals desk, by email.\nAttached: the 9-page renewal packet, signed on pages 3 and 7.\nNothing else is sent.',
    options: [{ id: 'send', label: 'Send it' }, { id: 'hold', label: 'Hold' }],
    protected: true,
    allow_text: true,
  }, 'claude (laptop)');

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

  store.saveLock(sampleLock(), { quiet: true });
}

export function resetDemo(store) {
  store.db.exec("DELETE FROM asks; DELETE FROM task_links; DELETE FROM time_entries; DELETE FROM activity; DELETE FROM tasks; DELETE FROM sqlite_sequence WHERE name IN ('tasks','activity','time_entries','asks'); DELETE FROM settings;");
  seedDemo(store);
  store.emit();
}
