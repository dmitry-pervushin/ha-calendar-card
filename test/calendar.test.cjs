const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const source = fs.readFileSync(require.resolve('../outlook-calendar-card.js'), 'utf8');

function setup() {
  const dom = new JSDOM('', { runScripts: 'outside-only', url: 'https://home-assistant.test' });
  const { window } = dom;
  window.console.warn = () => {};
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  window.eval(source);
  const card = window.document.createElement('outlook-calendar-card');
  card._scheduleLoad = () => {};
  card.setConfig({ calendars: [{ entity: 'calendar.work' }] });
  card.hass = {
    locale: { language: 'en' },
    states: {
      'calendar.work': { state: 'on', attributes: { color: '#123456', icon: 'mdi:briefcase', friendly_name: 'Work', supported_features: 1 } },
      'calendar.readonly': { state: 'off', attributes: { supported_features: 0 } }
    },
    callApi: async () => [{ summary: '<Meeting>', start: { dateTime: '2026-11-11T10:00:00' }, end: { dateTime: '2026-11-11T11:00:00' } }],
    callService: async () => {}
  };
  card._setActiveDate(new Date(2026, 10, 11));
  window.document.body.appendChild(card);
  return { card, window, dom };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

 test('calendar attributes are defaults; explicit color and empty prefix take priority', async () => {
  const { card, dom } = setup();
  const calendar = card._calendars[0];
  assert.equal(await card._getCalendarColor(calendar), '#123456');
  assert.equal(card._getCalendarIcon(calendar), 'mdi:briefcase');
  assert.equal(await card._getCalendarColor({ ...calendar, color: 'red' }), 'red');
  assert.equal(card._getCalendarIcon({ ...calendar, prefix: '' }), '');
  assert.equal(card._getCalendarIcon({ ...calendar, prefix: 'Work: ' }), '');
  card._hass.states['calendar.work'].attributes.color = undefined;
  assert.equal(await card._getCalendarColor(calendar), 'var(--color-2, var(--primary-color))');
  dom.window.close();
});

test('metadata changes invalidate the event cache', () => {
  const { card, dom } = setup();
  const before = card._configKey();
  card._hass.states['calendar.work'].attributes.icon = 'mdi:home';
  assert.notEqual(card._configKey(), before);
  dom.window.close();
});

test('icons render as elements and summaries remain escaped in all views', async () => {
  const { card, dom } = setup();
  await card.loadEvents(true);
  assert.equal(card._events.length, 1);
  for (const view of ['day', 'week', 'two-weeks', 'month']) {
    card._setView(view);
    card.render();
    assert.ok(card.querySelector('ha-icon[icon="mdi:briefcase"]'), view);
    assert.ok(card.innerHTML.includes('&lt;Meeting&gt;'), view);
    assert.equal(card.querySelector('meeting'), null);
  }
  const event = card._events[0];
  const merged = card._mergeDuplicateEvents([event, { ...event, icon: 'mdi:home', color: 'red' }]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].icons.length, 2);
  assert.equal(merged[0].colors.length, 2);
  dom.window.close();
});

test('read-only calendars cannot be selected or submitted', () => {
  const { card, dom } = setup();
  card.setConfig({ calendars: [{ entity: 'calendar.readonly' }] });
  card.render();
  assert.equal(card.querySelector('[data-action="add"]').disabled, true);
  card._openEventDialog();
  assert.equal(card.querySelector('dialog'), null);
  assert.throws(() => card._eventServiceData({ entity: 'calendar.readonly' }), /does not support/);
  dom.window.close();
});

test('timed events send ISO timestamps and refresh after successful creation', async () => {
  const { card, window, dom } = setup();
  let sent, refreshed = 0;
  card._hass.callService = async (...args) => { sent = args; };
  card.loadEvents = async force => { assert.equal(force, true); refreshed++; };
  card.render();
  card.querySelector('[data-action="add"]').click();
  const form = card.querySelector('form');
  form.elements.summary.value = ' Team meeting ';
  form.elements.start.value = '2026-11-11T10:00';
  form.elements.end.value = '2026-11-11T11:00';
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.deepEqual(sent.slice(0, 2), ['calendar', 'create_event']);
  assert.equal(sent[2].summary, 'Team meeting');
  assert.equal(sent[2].entity_id, 'calendar.work');
  assert.equal(sent[2].start_date_time, new Date('2026-11-11T10:00').toISOString());
  assert.equal(refreshed, 1);
  assert.equal(card.querySelector('dialog'), null);
  dom.window.close();
});

test('all-day mode defaults to an exclusive next-day end date', async () => {
  const { card, window, dom } = setup();
  let data;
  card._hass.callService = async (_domain, _service, values) => { data = values; };
  card.loadEvents = async () => {};
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.summary.value = 'Holiday';
  form.elements.allDay.click();
  assert.equal(form.elements.start.type, 'date');
  assert.equal(form.elements.start.value, '2026-11-11');
  assert.equal(form.elements.end.value, '2026-11-12');
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(data.start_date, '2026-11-11');
  assert.equal(data.end_date, '2026-11-12');
  assert.equal(data.start_date_time, undefined);
  dom.window.close();
});

test('invalid ranges and empty titles are rejected before calling the service', () => {
  const { card, dom } = setup();
  const values = { entity: 'calendar.work', summary: 'Test', start: '2026-11-11T12:00', end: '2026-11-11T11:00', location: '', description: '' };
  assert.throws(() => card._eventServiceData(values), /End must be after start/);
  assert.throws(() => card._eventServiceData({ ...values, summary: '  ' }), /Enter an event title/);
  dom.window.close();
});

test('errors keep the form editable and background rendering preserves user input', async () => {
  const { card, window, dom } = setup();
  card._hass.callService = async () => { throw new Error('Permission denied'); };
  card.render();
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.summary.value = 'Keep this title';
  card.render();
  assert.equal(card.querySelector('form'), form);
  assert.equal(form.elements.summary.value, 'Keep this title');
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(card.querySelector('[data-error]').textContent, 'Permission denied');
  assert.equal(form.elements.summary.disabled, false);
  dom.window.close();
});

test('omitting calendars discovers all calendar entities when hass arrives', async () => {
  const { card, dom } = setup();
  const hass = card.hass;
  card._hass = undefined;
  card.setConfig({});
  assert.equal(card._calendars.length, 0);
  hass.states['sensor.temperature'] = { state: '20', attributes: {} };
  card.hass = hass;
  assert.deepEqual(Array.from(card._calendars, calendar => calendar.entity), ['calendar.readonly', 'calendar.work']);
  const requested = [];
  hass.callApi = async (_method, path) => { requested.push(path); return []; };
  await card.loadEvents(true);
  assert.equal(requested.length, 2);
  assert.ok(requested.some(path => path.startsWith('calendars/calendar.work?')));
  assert.ok(requested.some(path => path.startsWith('calendars/calendar.readonly?')));
  dom.window.close();
});

test('automatic selection follows calendars being added and removed', () => {
  const { card, dom } = setup();
  card.setConfig({});
  const before = card._configKey();
  const hass = card.hass;
  hass.states['calendar.family'] = { state: 'off', attributes: { supported_features: 1 } };
  delete hass.states['calendar.readonly'];
  card.hass = hass;
  assert.deepEqual(Array.from(card._calendars, calendar => calendar.entity), ['calendar.family', 'calendar.work']);
  assert.notEqual(card._configKey(), before);
  assert.equal(card._writableCalendars().length, 2);
  dom.window.close();
});

test('explicit calendar lists and empty lists override automatic discovery', () => {
  const { card, dom } = setup();
  card.setConfig({ calendars: [] });
  card.hass = card.hass;
  assert.equal(card._calendars.length, 0);
  card.setConfig({ calendars: [{ entity: 'calendar.work', prefix: '', color: 'red' }] });
  card.hass = card.hass;
  assert.equal(card._calendars.length, 1);
  assert.equal(card._calendars[0].entity, 'calendar.work');
  assert.equal(card._calendars[0].prefix, '');
  assert.equal(card._calendars[0].color, 'red');
  dom.window.close();
});

test('calendar UI colors are read from registry options and reach event backgrounds', async () => {
  const { card, dom } = setup();
  delete card.hass.states['calendar.work'].attributes.color;
  const requests = [];
  let color = '#aabbcc';
  card.hass.callWS = async message => {
    requests.push(message);
    return { options: { calendar: { color } } };
  };
  await card.loadEvents(true);
  assert.equal(requests[0].type, 'config/entity_registry/get');
  assert.equal(requests[0].entity_id, 'calendar.work');
  assert.equal(card._events[0].color, '#aabbcc');
  assert.equal(card._eventBackground(card._events[0]).background, '#aabbcc');
  for (const view of ['day', 'week', 'two-weeks', 'month']) {
    card._setView(view);
    card.render();
    assert.ok(card.innerHTML.includes('background:#aabbcc'), view);
  }
  color = '#112233';
  await card.loadEvents(true);
  assert.equal(card._events[0].color, '#112233');
  dom.window.close();
});

test('theme colors in registry options use Home Assistant CSS variables', async () => {
  const { card, dom } = setup();
  delete card.hass.states['calendar.work'].attributes.color;
  card.hass.entities = { 'calendar.work': { options: { calendar: { color: 'deep-orange' } } } };
  assert.equal(await card._getCalendarColor(card._calendars[0]), 'var(--deep-orange-color)');
  const key = card._configKey();
  card.hass.entities['calendar.work'].options.calendar.color = 'blue-grey';
  assert.notEqual(card._configKey(), key);
  assert.equal(await card._getCalendarColor(card._calendars[0]), 'var(--blue-grey-color)');
  assert.equal(await card._getCalendarColor({ entity: 'calendar.work', color: 'red' }), 'red');
  dom.window.close();
});

test('registry errors fall back to distinct palette colors without losing events', async () => {
  const { card, dom } = setup();
  delete card.hass.states['calendar.work'].attributes.color;
  card.hass.callWS = async () => { throw new Error('Not allowed'); };
  await card.loadEvents(true);
  assert.equal(card._events.length, 1);
  assert.equal(card._events[0].color, 'var(--color-2, var(--primary-color))');
  assert.equal(await card._getCalendarColor({ entity: 'calendar.readonly' }), 'var(--color-1, var(--primary-color))');
  dom.window.close();
});

function seriesValues(overrides = {}) {
  return {
    entities: ['calendar.work'], summary: 'Class', start: '2026-11-14T10:00', end: '2026-11-14T11:00',
    allDay: false, description: '', location: '', recurrence: 'weekly', interval: 1,
    weekdays: [6], until: '2026-12-05', excludeCalendars: [], schoolYear: false,
    ...overrides
  };
}

function addCalendar(card, entity, writable = false) {
  card.hass.states[entity] = { state: 'off', attributes: { friendly_name: entity, supported_features: writable ? 1 : 0 } };
  if (writable) card.setConfig({ calendars: [...card._calendars, { entity }] });
}

const dates = (card, items) => Array.from(items, item => card._localDateValue(item.start, true));

test('weekly series creates every Saturday in multiple calendars', async () => {
  const { card, dom } = setup();
  addCalendar(card, 'calendar.family', true);
  const plan = await card._planEventSeries(seriesValues({ entities: ['calendar.work', 'calendar.family', 'calendar.work'] }));
  assert.deepEqual(dates(card, plan.accepted), ['2026-11-14', '2026-11-21', '2026-11-28', '2026-12-05']);
  assert.equal(plan.tasks.length, 8);
  const sent = [];
  card.hass.callService = async (_domain, _service, data) => sent.push(data);
  await card._writeEventPlan(plan, new Set());
  assert.equal(sent.length, 8);
  assert.equal(sent[0].entity_id, 'calendar.work');
  assert.equal(sent[1].entity_id, 'calendar.family');
  dom.window.close();
});

test('a holiday at another time of day still excludes the entire date', async () => {
  const { card, dom } = setup();
  addCalendar(card, 'calendar.holidays');
  card.hass.callApi = async () => [
    { summary: 'Evening holiday', start: { dateTime: '2026-11-21T20:00:00' }, end: { dateTime: '2026-11-21T21:00:00' } },
    { summary: 'Break', start: { date: '2026-11-28' }, end: { date: '2026-12-01' } }
  ];
  const plan = await card._planEventSeries(seriesValues({ excludeCalendars: ['calendar.holidays'] }));
  assert.deepEqual(dates(card, plan.accepted), ['2026-11-14', '2026-12-05']);
  assert.equal(plan.skipped.length, 2);
  assert.equal(plan.skipped[0].reasons[0].summary, 'Evening holiday');
  dom.window.close();
});

test('any selected exclusion calendar can veto a date; midnight ends are exclusive', async () => {
  const { card, dom } = setup();
  addCalendar(card, 'calendar.breaks');
  addCalendar(card, 'calendar.holidays');
  card.hass.callApi = async (_method, path) => path.includes('calendar.breaks?')
    ? [{ summary: 'Break', start: '2026-11-13', end: '2026-11-14' }]
    : [{ summary: 'Holiday', start: '2026-11-21', end: '2026-11-22' }];
  const plan = await card._planEventSeries(seriesValues({ excludeCalendars: ['calendar.breaks', 'calendar.holidays'] }));
  assert.deepEqual(dates(card, plan.accepted), ['2026-11-14', '2026-11-28', '2026-12-05']);
  assert.equal(plan.skipped.length, 1);
  dom.window.close();
});

test('school-year cutoff is the earliest event starting in summer, regardless of title', async () => {
  const { card, dom } = setup();
  addCalendar(card, 'calendar.breaks');
  card.hass.callApi = async (_method, path) => {
    const url = new URL(path, 'https://ha.test/');
    assert.equal(new Date(url.searchParams.get('start')).getFullYear(), 2027);
    return [
      { summary: 'August break', start: '2027-08-01', end: '2027-08-31' },
      { summary: 'School closed', start: '2027-06-12', end: '2027-07-01' },
      { summary: 'Spring break', start: '2027-05-29', end: '2027-06-05' }
    ];
  };
  const plan = await card._planEventSeries(seriesValues({ start: '2027-05-29T10:00', end: '2027-05-29T11:00', schoolYear: true, holidayCalendar: 'calendar.breaks' }));
  assert.deepEqual(dates(card, plan.accepted), ['2027-05-29', '2027-06-05']);
  assert.equal(plan.summer.summary, 'School closed');
  dom.window.close();
});

test('September school year searches the following summer; missing summer aborts', async () => {
  const { card, dom } = setup();
  addCalendar(card, 'calendar.breaks');
  card.hass.callApi = async (_method, path) => {
    const url = new URL(path, 'https://ha.test/');
    assert.equal(new Date(url.searchParams.get('start')).getFullYear(), 2027);
    return [];
  };
  await assert.rejects(() => card._planEventSeries(seriesValues({ schoolYear: true, holidayCalendar: 'calendar.breaks' })), /No summer holiday/);
  dom.window.close();
});

test('calendar read errors and malformed exclusion dates abort before any writes', async () => {
  const { card, dom } = setup();
  addCalendar(card, 'calendar.breaks');
  card.hass.callApi = async () => { throw new Error('Read denied'); };
  await assert.rejects(() => card._planEventSeries(seriesValues({ excludeCalendars: ['calendar.breaks'] })), /Read denied/);
  card.hass.callApi = async () => [{ summary: 'Bad', start: 'bad-date', end: 'bad-date' }];
  await assert.rejects(() => card._planEventSeries(seriesValues({ excludeCalendars: ['calendar.breaks'] })), /Invalid event dates/);
  card.hass.states['calendar.breaks'].state = 'unavailable';
  await assert.rejects(() => card._planEventSeries(seriesValues({ excludeCalendars: ['calendar.breaks'] })), /Calendar unavailable/);
  dom.window.close();
});

test('all-day repeats preserve exclusive ends and skip multi-day occurrences touching a holiday', async () => {
  const { card, dom } = setup();
  addCalendar(card, 'calendar.breaks');
  card.hass.callApi = async () => [{ start: '2026-11-22', end: '2026-11-23', summary: 'Sunday holiday' }];
  const plan = await card._planEventSeries(seriesValues({ allDay: true, start: '2026-11-14', end: '2026-11-16', excludeCalendars: ['calendar.breaks'] }));
  assert.equal(plan.tasks[0].data.start_date, '2026-11-14');
  assert.equal(plan.tasks[0].data.end_date, '2026-11-16');
  assert.deepEqual(dates(card, plan.skipped), ['2026-11-21']);
  dom.window.close();
});

test('daily and every-other-week repeats honor interval and inclusive end date', async () => {
  const { card, dom } = setup();
  const daily = await card._planEventSeries(seriesValues({ recurrence: 'daily', interval: 2, until: '2026-11-18' }));
  assert.deepEqual(dates(card, daily.accepted), ['2026-11-14', '2026-11-16', '2026-11-18']);
  const weekly = await card._planEventSeries(seriesValues({ interval: 2 }));
  assert.deepEqual(dates(card, weekly.accepted), ['2026-11-14', '2026-11-28']);
  await assert.rejects(() => card._planEventSeries(seriesValues({ weekdays: [] })), /Select days/);
  await assert.rejects(() => card._planEventSeries(seriesValues({ until: '' })), /end date/);
  await assert.rejects(() => card._planEventSeries(seriesValues({ entities: [] })), /at least one calendar/);
  dom.window.close();
});

test('retry skips already completed calendar writes', async () => {
  const { card, dom } = setup();
  addCalendar(card, 'calendar.family', true);
  const plan = await card._planEventSeries(seriesValues({ recurrence: 'none', entities: ['calendar.work', 'calendar.family'] }));
  const completed = new Set();
  let fail = true;
  const successes = [];
  card.hass.callService = async (_domain, _service, data) => {
    if (data.entity_id === 'calendar.family' && fail) throw new Error('Offline');
    successes.push(data.entity_id);
  };
  await assert.rejects(() => card._writeEventPlan(plan, completed), /Offline/);
  assert.equal(completed.size, 1);
  fail = false;
  await card._writeEventPlan(plan, completed);
  assert.deepEqual(successes, ['calendar.work', 'calendar.family']);
  dom.window.close();
});

test('complex form previews before writing, and invalidates preview on edits', async () => {
  const { card, window, dom } = setup();
  addCalendar(card, 'calendar.family', true);
  const sent = [];
  card.hass.callService = async (_domain, _service, data) => sent.push(data);
  card.loadEvents = async () => {};
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.summary.value = 'Class';
  form.querySelector('[name="destination"][value="calendar.family"]').click();
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(sent.length, 0);
  assert.equal(card.querySelector('[data-preview]').hidden, false);
  form.elements.summary.value = 'New title';
  form.elements.summary.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(card.querySelector('[data-preview]').hidden, true);
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(sent.length, 0);
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(sent.length, 2);
  assert.equal(sent[0].summary, 'New title');
  dom.window.close();
});

test('templates save and restore calendar selections, recurrence and time on a new date', () => {
  const { card, window, dom } = setup();
  addCalendar(card, 'calendar.breaks');
  card._openEventDialog();
  let form = card.querySelector('form');
  form.elements.summary.value = 'Swimming';
  form.elements.start.value = '2026-11-14T15:30';
  form.elements.end.value = '2026-11-14T16:30';
  form.elements.recurrence.value = 'weekly';
  form.elements.schoolYear.checked = true;
  form.elements.holidayCalendar.value = 'calendar.breaks';
  form.querySelector('[name="exclusion"][value="calendar.breaks"]').checked = true;
  form.elements.templateName.value = 'Saturday swimming';
  form.querySelector('[data-save-template]').click();
  assert.equal(card._readEventTemplates().length, 1);
  assert.equal(card._readEventTemplates()[0].values.start, undefined);
  form.querySelector('[data-cancel]').click();
  card._setActiveDate(new Date(2027, 0, 9));
  card._openEventDialog();
  form = card.querySelector('form');
  form.elements.template.value = 'saved:0';
  form.elements.template.dispatchEvent(new window.Event('change'));
  assert.equal(form.elements.start.value, '2027-01-09T15:30');
  assert.equal(form.elements.end.value, '2027-01-09T16:30');
  assert.equal(form.elements.summary.value, 'Swimming');
  assert.equal(form.elements.schoolYear.checked, true);
  assert.equal(form.querySelector('[name="exclusion"][value="calendar.breaks"]').checked, true);
  dom.window.close();
});

test('school template preselects holiday calendars and enables school-year recurrence', () => {
  const { card, window, dom } = setup();
  addCalendar(card, 'calendar.breaks');
  card.hass.states['calendar.breaks'].attributes.friendly_name = 'Каникулы';
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.template.value = 'school';
  form.elements.template.dispatchEvent(new window.Event('change'));
  assert.equal(form.elements.recurrence.value, 'weekly');
  assert.equal(form.elements.schoolYear.checked, true);
  assert.equal(form.elements.holidayCalendar.value, 'calendar.breaks');
  assert.equal(form.querySelector('[name="exclusion"][value="calendar.breaks"]').checked, true);
  assert.equal(card.querySelector('[data-school-year]').hidden, false);
  dom.window.close();
});

test('weekly wall-clock times survive daylight-saving transitions', async () => {
  const { card, dom } = setup();
  const plan = await card._planEventSeries(seriesValues({ start: '2027-03-27T10:00', end: '2027-03-27T11:00', until: '2027-04-10' }));
  assert.deepEqual(dates(card, plan.accepted), ['2027-03-27', '2027-04-03', '2027-04-10']);
  assert.ok(plan.accepted.every(item => item.start.getHours() === 10 && item.end.getHours() === 11));
  const allDay = await card._planEventSeries(seriesValues({ allDay: true, recurrence: 'daily', start: '2027-03-27', end: '2027-03-28', until: '2027-03-30' }));
  assert.equal(allDay.tasks[2].data.start_date, '2027-03-29');
  assert.equal(allDay.tasks[2].data.end_date, '2027-03-30');
  dom.window.close();
});

test('overnight events also check the following day for holidays', async () => {
  const { card, dom } = setup();
  addCalendar(card, 'calendar.breaks');
  card.hass.callApi = async () => [{ start: '2026-11-15T18:00:00', end: '2026-11-15T19:00:00', summary: 'Sunday holiday' }];
  const plan = await card._planEventSeries(seriesValues({ start: '2026-11-14T23:00', end: '2026-11-15T01:00', until: '2026-11-21', excludeCalendars: ['calendar.breaks'] }));
  assert.deepEqual(dates(card, plan.accepted), ['2026-11-21']);
  assert.deepEqual(dates(card, plan.skipped), ['2026-11-14']);
  dom.window.close();
});

test('partial failure locks the plan and UI retry only sends remaining writes', async () => {
  const { card, window, dom } = setup();
  addCalendar(card, 'calendar.family', true);
  let fail = true;
  const successes = [];
  card.loadEvents = async () => {};
  card.hass.callService = async (_domain, _service, data) => {
    if (fail && data.entity_id === 'calendar.family') throw new Error('Offline');
    successes.push(data.entity_id);
  };
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.summary.value = 'Class';
  form.querySelector('[name="destination"][value="calendar.family"]').click();
  const submit = () => form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  submit(); await tick(); // Preview.
  submit(); await tick(); // First calendar succeeds, second fails.
  assert.equal(form.elements.summary.disabled, true);
  assert.equal(form.querySelector('[type="submit"]').disabled, false);
  assert.match(card.querySelector('[data-error]').textContent, /1 \/ 2/);
  fail = false;
  submit(); await tick();
  assert.deepEqual(successes, ['calendar.work', 'calendar.family']);
  assert.equal(card.querySelector('dialog'), null);
  dom.window.close();
});

test('an all-excluded preview can be edited and recreated without getting stuck', async () => {
  const { card, window, dom } = setup();
  addCalendar(card, 'calendar.breaks');
  card.hass.callApi = async () => [{ start: '2026-11-11', end: '2026-11-12', summary: 'Holiday' }];
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.summary.value = 'Class';
  const exclusion = form.querySelector('[name="exclusion"][value="calendar.breaks"]');
  exclusion.click();
  form.querySelector('[data-plan]').click(); await tick();
  assert.equal(form.querySelector('[type="submit"]').disabled, true);
  exclusion.click();
  assert.equal(form.querySelector('[type="submit"]').disabled, false);
  assert.equal(card.querySelector('[data-preview]').hidden, true);
  dom.window.close();
});

test('templates are scoped per user and can be deleted', () => {
  const { card, window, dom } = setup();
  card.hass.user = { id: 'alice' };
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.templateName.value = 'Class';
  form.querySelector('[data-save-template]').click();
  assert.equal(card._readEventTemplates().length, 1);
  card.hass.user = { id: 'bob' };
  assert.equal(card._readEventTemplates().length, 0);
  card.hass.user = { id: 'alice' };
  form.querySelector('[data-delete-template]').click();
  assert.equal(card._readEventTemplates().length, 0);
  window.localStorage.setItem(card._eventTemplateStorageKey(), 'broken json');
  assert.equal(card._readEventTemplates().length, 0);
  dom.window.close();
});

test('curated event icons round-trip between MDI and Unicode titles', () => {
  const { card, dom } = setup();
  const choices = [
    ['mdi:drama-masks', '🎭'], ['mdi:music', '🎵'], ['mdi:tennis-ball', '🎾'],
    ['mdi:sail-boat', '⛵'], ['mdi:soccer', '⚽'], ['mdi:run', '🏃'],
    ['mdi:cat', '🐱'], ['mdi:dog', '🐶'], ['mdi:school', '🏫']
  ];
  for (const [icon, emoji] of choices) {
    assert.equal(card._eventSummaryWithIcon('Lesson', icon), `${emoji} Lesson`);
    const parsed = card._parseEventTitle(`${emoji} Lesson`);
    assert.equal(parsed.eventIcon, icon);
    assert.equal(parsed.summary, 'Lesson');
  }
  assert.equal(card._parseEventTitle('⛵️ Sailing').eventIcon, 'mdi:sail-boat');
  assert.equal(card._parseEventTitle('🏃🏽 Running').summary, '🏃🏽 Running');
  assert.equal(card._parseEventTitle('🦄 Unicorn').eventIcon, '');
  assert.equal(card._eventSummaryWithIcon('Lesson', 'mdi:atom'), '[mdi:atom] Lesson');
  assert.equal(card._parseEventTitle('[mdi:atom] Lesson').eventIcon, 'mdi:atom');
  dom.window.close();
});

test('event creation stores Unicode in summary, preserves description and avoids duplicate prefixes', () => {
  const { card, dom } = setup();
  const values = { ...seriesValues(), entity: 'calendar.work', eventIcon: 'mdi:tennis-ball', description: 'Bring a racket' };
  assert.equal(card._eventServiceData(values).summary, '🎾 Class');
  assert.equal(card._eventServiceData(values).description, 'Bring a racket');
  assert.equal(card._eventServiceData({ ...values, summary: '🎾 Class' }).summary, '🎾 Class');
  assert.equal(card._eventServiceData({ ...values, summary: '🎾 🎵 Class' }).summary, '🎾 🎵 Class');
  assert.equal(card._eventServiceData({ ...values, eventIcon: '', summary: '🐱 Vet' }).summary, '🐱 Vet');
  assert.throws(() => card._eventServiceData({ ...values, eventIcon: 'mdi:tennis-ball" onclick="bad' }), /MDI/);
  assert.equal(card._eventServiceData({ ...values, summary: '🎾 ' }).summary, '🎾');
  dom.window.close();
});

test('icon buttons update title immediately and typing Unicode selects MDI in reverse', () => {
  const { card, window, dom } = setup();
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.summary.value = 'Tennis';
  form.querySelector('[data-icon-choice="mdi:tennis-ball"]').click();
  assert.equal(form.elements.summary.value, '🎾 Tennis');
  assert.equal(form.elements.eventIcon.value, 'mdi:tennis-ball');
  form.elements.summary.value = '🎭 Theatre';
  form.elements.summary.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(form.elements.eventIcon.value, 'mdi:drama-masks');
  form.querySelector('[data-icon-choice=""]').click();
  assert.equal(form.elements.summary.value, 'Theatre');
  assert.equal(form.elements.eventIcon.value, '');
  dom.window.close();
});

test('Unicode event icons survive loading, merge once and render alongside calendar prefixes', async () => {
  const { card, dom } = setup();
  addCalendar(card, 'calendar.family', true);
  card.hass.callApi = async () => [{ summary: '🎾 <Lesson>', start: '2026-11-11T10:00:00', end: '2026-11-11T11:00:00' }];
  await card.loadEvents(true);
  assert.equal(card._events.length, 1);
  assert.equal(card._events[0].eventIcons.length, 1);
  assert.equal(card._events[0].summary, '<Lesson>');
  for (const view of ['day', 'week', 'two-weeks', 'month']) {
    card._setView(view);
    card.render();
    assert.equal(card.querySelectorAll('ha-icon[icon="mdi:tennis-ball"]').length, 1, view);
    assert.ok(card.querySelector('ha-icon[icon="mdi:briefcase"]'), view);
    assert.ok(card.innerHTML.includes('&lt;Lesson&gt;'), view);
    assert.equal(card.querySelector('lesson'), null);
  }
  dom.window.close();
});

test('event icons are copied to every date and calendar in a series', async () => {
  const { card, dom } = setup();
  addCalendar(card, 'calendar.family', true);
  const plan = await card._planEventSeries(seriesValues({ eventIcon: 'mdi:sail-boat', entities: ['calendar.work', 'calendar.family'] }));
  assert.equal(plan.tasks.length, 8);
  assert.ok(plan.tasks.every(task => task.data.summary === '⛵ Class'));
  dom.window.close();
});

test('saved templates restore event icons and Unicode titles', () => {
  const { card, window, dom } = setup();
  card._openEventDialog();
  let form = card.querySelector('form');
  form.elements.summary.value = 'Tennis';
  form.querySelector('[data-icon-choice="mdi:tennis-ball"]').click();
  form.elements.templateName.value = 'Tennis class';
  form.querySelector('[data-save-template]').click();
  form.querySelector('[data-cancel]').click();
  card._openEventDialog();
  form = card.querySelector('form');
  form.elements.template.value = 'saved:0';
  form.elements.template.dispatchEvent(new window.Event('change'));
  assert.equal(form.elements.eventIcon.value, 'mdi:tennis-ball');
  assert.equal(form.elements.summary.value, '🎾 Tennis');
  dom.window.close();
});

test('Home Assistant icon picker updates Unicode title when available', () => {
  const { card, window, dom } = setup();
  window.customElements.define('ha-icon-picker', class extends window.HTMLElement {});
  card._openEventDialog();
  const form = card.querySelector('form');
  const picker = card.querySelector('ha-icon-picker');
  form.elements.summary.value = 'Vet';
  assert.equal(card.querySelector('[data-icon-fallback]').hidden, true);
  picker.dispatchEvent(new window.CustomEvent('value-changed', { detail: { value: 'mdi:cat' } }));
  assert.equal(form.elements.summary.value, '🐱 Vet');
  assert.equal(form.elements.eventIcon.value, 'mdi:cat');
  assert.equal(picker.value, 'mdi:cat');
  dom.window.close();
});

async function loadEditableEvent(card, overrides = {}) {
  card.hass.states['calendar.work'].attributes.supported_features = 5;
  const updates = [];
  card.hass.callWS = async message => { if (message.type === 'calendar/event/update') updates.push(message); };
  card.hass.callApi = async () => [{
    uid: 'event-123', summary: '🎾 Tennis', description: 'Bring a racket', location: 'Court 2',
    start: '2026-11-11T10:00:00', end: '2026-11-11T11:00:00', ...overrides
  }];
  await card.loadEvents(true);
  return updates;
}

test('clicking events opens prefilled editing in day, week and month views', async () => {
  const { card, dom } = setup();
  await loadEditableEvent(card);
  for (const view of ['day', 'week', 'two-weeks', 'month']) {
    card._setView(view);
    card.render();
    const event = card.querySelector('[data-event-index]');
    assert.equal(event.getAttribute('role'), 'button', view);
    event.click();
    const form = card.querySelector('form');
    assert.equal(form.elements.summary.value, '🎾 Tennis', view);
    assert.equal(form.elements.eventIcon.value, 'mdi:tennis-ball', view);
    assert.equal(form.elements.start.value, '2026-11-11T10:00', view);
    assert.equal(form.elements.description.value, 'Bring a racket', view);
    assert.equal(form.elements.location.value, 'Court 2', view);
    assert.equal(form.querySelector('[type="submit"]').textContent, 'Save changes', view);
    assert.ok(Array.from(form.querySelectorAll('[data-create-only]')).every(element => element.hidden), view);
    form.querySelector('[data-cancel]').click();
  }
  dom.window.close();
});

test('saving edits updates the existing UID without creating a new event', async () => {
  const { card, window, dom } = setup();
  const updates = await loadEditableEvent(card);
  let created = 0, refreshed = 0;
  card.hass.callService = async () => { created++; };
  card.loadEvents = async () => { refreshed++; };
  card.querySelector('[data-event-index]').click();
  const form = card.querySelector('form');
  form.elements.summary.value = 'New lesson';
  form.querySelector('[data-icon-choice="mdi:music"]').click();
  form.elements.start.value = '2026-11-12T15:00';
  form.elements.end.value = '2026-11-12T16:00';
  form.elements.description.value = 'New description';
  form.elements.location.value = 'Room 3';
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].uid, 'event-123');
  assert.equal(updates[0].entity_id, 'calendar.work');
  assert.equal(updates[0].event.summary, '🎵 New lesson');
  assert.equal(updates[0].event.description, 'New description');
  assert.equal(updates[0].event.location, 'Room 3');
  assert.equal(updates[0].event.dtstart, new Date('2026-11-12T15:00').toISOString());
  assert.equal(created, 0);
  assert.equal(refreshed, 1);
  assert.equal(card.querySelector('dialog'), null);
  dom.window.close();
});

test('merged copies retain separate UIDs and editing selects one original calendar entry', async () => {
  const { card, window, dom } = setup();
  addCalendar(card, 'calendar.family', true);
  card.hass.states['calendar.work'].attributes.supported_features = 5;
  card.hass.states['calendar.family'].attributes.supported_features = 5;
  const updates = [];
  card.hass.callWS = async message => { if (message.type === 'calendar/event/update') updates.push(message); };
  card.hass.callApi = async (_method, path) => [{
    uid: path.includes('calendar.work?') ? 'work-uid' : 'family-uid', summary: 'Tennis',
    description: path.includes('calendar.work?') ? 'Work notes' : 'Family notes',
    start: '2026-11-11T10:00:00', end: '2026-11-11T11:00:00'
  }];
  await card.loadEvents(true);
  assert.equal(card._events.length, 1);
  assert.equal(card._events[0].sources.length, 2);
  card.querySelector('[data-event-index]').click();
  const form = card.querySelector('form');
  form.elements.editSource.value = '1';
  form.elements.editSource.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(form.elements.description.value, 'Family notes');
  form.elements.summary.value = 'Family tennis';
  card.loadEvents = async () => {};
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].uid, 'family-uid');
  assert.equal(updates[0].entity_id, 'calendar.family');
  dom.window.close();
});

test('all-day events open from the keyboard and preserve exclusive end dates', async () => {
  const { card, window, dom } = setup();
  const updates = await loadEditableEvent(card, { start: '2026-11-11', end: '2026-11-12' });
  card.querySelector('[data-event-index]').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  const form = card.querySelector('form');
  assert.equal(form.elements.allDay.checked, true);
  assert.equal(form.elements.start.type, 'date');
  assert.equal(form.elements.end.value, '2026-11-12');
  card.loadEvents = async () => {};
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(updates[0].event.dtstart, '2026-11-11');
  assert.equal(updates[0].event.dtend, '2026-11-12');
  dom.window.close();
});

test('recurring updates identify only this occurrence and do not change future ones', async () => {
  const { card, dom } = setup();
  const updates = await loadEditableEvent(card, { rrule: 'FREQ=WEEKLY', recurrence_id: '2026-11-11T10:00:00' });
  const source = card._events[0].sources[0];
  await card._updateCalendarEvent(source, { ...seriesValues(), summary: 'Changed' });
  assert.equal(updates[0].recurrence_id, '2026-11-11T10:00:00');
  assert.equal(updates[0].recurrence_range, '');
  assert.equal(updates[0].event.rrule, undefined);
  dom.window.close();
});

test('update-only calendars can be edited without CREATE_EVENT support', async () => {
  const { card, dom } = setup();
  const updates = await loadEditableEvent(card);
  card.hass.states['calendar.work'].attributes.supported_features = 4;
  assert.equal(card._writableCalendars().length, 0);
  card.querySelector('[data-event-index]').click();
  assert.equal(card.querySelector('[type="submit"]').disabled, false);
  await card._updateCalendarEvent(card._events[0].sources[0], seriesValues());
  assert.equal(updates.length, 1);
  dom.window.close();
});

test('read-only calendars and missing event identities explain why saving is unavailable', async () => {
  const { card, dom } = setup();
  await loadEditableEvent(card);
  const source = card._events[0].sources[0];
  assert.match(card._eventEditUnavailableReason({ ...source, uid: '' }), /event ID/);
  assert.match(card._eventEditUnavailableReason({ ...source, rrule: 'FREQ=WEEKLY', recurrence_id: undefined }), /occurrence/);
  card.hass.states['calendar.work'].attributes.supported_features = 1;
  card.querySelector('[data-event-index]').click();
  assert.match(card.querySelector('[data-edit-status]').textContent, /does not support editing/);
  assert.equal(card.querySelector('[type="submit"]').disabled, true);
  assert.equal(card.querySelector('form').elements.summary.disabled, true);
  assert.equal(card.querySelector('[data-cancel]').disabled, false);
  await assert.rejects(() => card._updateCalendarEvent(source, seriesValues()), /does not support editing/);
  dom.window.close();
});

test('update failure preserves editable fields and invalid dates are rejected', async () => {
  const { card, window, dom } = setup();
  await loadEditableEvent(card);
  card.hass.callWS = async () => { throw new Error('Update denied'); };
  card.querySelector('[data-event-index]').click();
  const form = card.querySelector('form');
  form.elements.summary.value = 'Keep my changes';
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(card.querySelector('[data-error]').textContent, 'Update denied');
  assert.equal(form.elements.summary.disabled, false);
  assert.equal(form.elements.summary.value, 'Keep my changes');
  assert.equal(form.querySelector('[type="submit"]').disabled, false);
  await assert.rejects(() => card._updateCalendarEvent(card._events[0].sources[0], seriesValues({ end: '2026-11-14T09:00' })), /End must be after start/);
  dom.window.close();
});

test('editing preserves seconds in externally created events', async () => {
  const { card, window, dom } = setup();
  const updates = await loadEditableEvent(card, { start: '2026-11-11T10:00:30', end: '2026-11-11T11:00:45' });
  card.querySelector('[data-event-index]').click();
  const form = card.querySelector('form');
  assert.equal(form.elements.start.value, '2026-11-11T10:00:30.000');
  card.loadEvents = async () => {};
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(updates[0].event.dtstart, new Date('2026-11-11T10:00:30').toISOString());
  assert.equal(updates[0].event.dtend, new Date('2026-11-11T11:00:45').toISOString());
  dom.window.close();
});

test('editing a Cyrillic title separates formerly merged copies', async () => {
  const { card, dom } = setup();
  const base = { start: new Date(2026, 10, 11, 10), end: new Date(2026, 10, 11, 11), allDay: false };
  const original = card._mergeDuplicateEvents([{ ...base, summary: 'Теннис', entity: 'calendar.work', uid: 'a' }, { ...base, summary: 'Теннис', entity: 'calendar.family', uid: 'b' }]);
  assert.equal(original.length, 1);
  const renamed = card._mergeDuplicateEvents([{ ...base, summary: 'Теннис', entity: 'calendar.work', uid: 'a' }, { ...base, summary: 'Музыка', entity: 'calendar.family', uid: 'b' }]);
  assert.equal(renamed.length, 2);
  const same = card._mergeDuplicateEvents([{ ...base, summary: 'Теннис!' }, { ...base, summary: '  ТЕННИС  ' }]);
  assert.equal(same.length, 1);
  dom.window.close();
});

test('English, Russian and French dictionaries cover every UI translation key', () => {
  const { window, dom } = setup();
  const translations = JSON.parse(source.match(/^const CARD_TRANSLATIONS = ([\s\S]*?);\n/)[1]);
  const keys = Object.keys(translations.en).sort();
  for (const language of ['ru', 'fr']) {
    assert.deepEqual(Object.keys(translations[language]).sort(), keys);
    assert.ok(Object.values(translations[language]).every(value => typeof value === 'string' && value.trim()));
  }
  const references = Array.from(source.matchAll(/(?:this\._text|\btext)\("([a-z_]+)"\)/g), match => match[1]);
  assert.ok(references.every(key => keys.includes(key)));
  dom.window.close();
});

test('navigation, empty state and create dialog follow the Home Assistant language', () => {
  const { card, dom } = setup();
  for (const [language, today, week, heading, noEvents, theatre, cancel] of [
    ['en', 'Today', 'Week', 'Add event', 'No events', 'Theatre', 'Cancel'],
    ['ru', 'Сегодня', 'Неделя', 'Добавить событие', 'Нет событий', 'Театр', 'Отмена'],
    ['fr', 'Aujourd’hui', 'Semaine', 'Ajouter un événement', 'Aucun événement', 'Théâtre', 'Annuler']
  ]) {
    card.hass = { ...card.hass, locale: { language } };
    card._setView('week');
    card.render();
    assert.equal(card.querySelector('[data-action="today"]').textContent, today);
    assert.equal(card.querySelector('[data-view="week"]').textContent, week);
    assert.ok(card.innerHTML.includes(noEvents));
    card.querySelector('[data-action="add"]').click();
    const dialog = card.querySelector('dialog');
    assert.equal(dialog.lang, language);
    assert.equal(dialog.querySelector('h2').textContent, heading);
    assert.equal(dialog.querySelector('[data-cancel]').textContent, cancel);
    assert.ok(dialog.querySelector('[data-icon-choice="mdi:drama-masks"]').textContent.includes(theatre));
    assert.equal(dialog.innerHTML.includes('__HA_CALENDAR_I18N_'), false);
    dialog.querySelector('[data-cancel]').click();
  }
  dom.window.close();
});

test('language codes support regional variants, legacy hass.language and English fallback', () => {
  const { card, dom } = setup();
  card.hass = { ...card.hass, locale: { language: 'fr_CA' }, language: 'ru' };
  assert.equal(card._locale(), 'fr-CA');
  assert.equal(card._labelToday(), 'Aujourd’hui');
  card.hass = { ...card.hass, locale: undefined, language: 'ru-RU' };
  assert.equal(card._locale(), 'ru-RU');
  assert.equal(card._labelToday(), 'Сегодня');
  for (const language of ['de-DE', 'invalid locale', '']) {
    card.hass = { ...card.hass, locale: { language }, language: undefined };
    assert.equal(card._locale(), 'en');
    assert.equal(card._labelToday(), 'Today');
  }
  dom.window.close();
});

test('dates and month headers use Home Assistant locale rather than browser locale', () => {
  const { card, dom } = setup();
  const date = new Date(2026, 10, 11, 13, 5);
  for (const language of ['en-GB', 'ru-RU', 'fr-FR', 'fr-CA']) {
    card.hass = { ...card.hass, locale: { language } };
    assert.equal(card._formatDateLabel(date), date.toLocaleDateString(language, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }));
    card._setView('month');
    assert.equal(card._getHeaderLabel(), card._getActiveDate().toLocaleDateString(language, { month: 'long', year: 'numeric' }));
  }
  dom.window.close();
});

test('time labels and time-axis width honor the Home Assistant 12/24-hour preference', () => {
  const { card, dom } = setup();
  const date = new Date(2026, 10, 11, 13, 5);
  for (const [format, hour12, width] of [['12', true, '84px'], ['24', false, '56px']]) {
    card.hass = { ...card.hass, locale: { language: 'en-US', time_format: format } };
    card._setView('day');
    card.render();
    assert.equal(card._formatTimeLabel(date), date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12 }));
    assert.ok(card.querySelector('[data-time-axis]').parentElement.style.gridTemplateColumns.startsWith(width));
    assert.equal(card._uses12HourTime(), hour12);
  }
  dom.window.close();
});

test('switching language translates an open dialog without changing input or calendar names', () => {
  const { card, dom } = setup();
  card.hass.states['calendar.work'].attributes.friendly_name = 'Save';
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.summary.value = 'Music';
  form.elements.description.value = 'Save';
  const start = form.elements.start.value;
  card.hass.locale.language = 'fr-FR';
  card.hass = card.hass;
  assert.equal(card.querySelector('form'), form);
  assert.equal(card.querySelector('h2').textContent, 'Ajouter un événement');
  assert.equal(card.querySelector('[data-cancel]').textContent, 'Annuler');
  assert.equal(form.querySelector('[type="submit"]').textContent, 'Créer');
  assert.equal(form.elements.summary.value, 'Music');
  assert.equal(form.elements.description.value, 'Save');
  assert.equal(form.elements.start.value, start);
  assert.equal(card.querySelector('[data-icon-choice="mdi:cat"]').getAttribute('aria-label'), 'Chat');
  assert.ok(form.querySelector('[name="destination"]').parentElement.textContent.includes('Save'));
  assert.equal(card.querySelector('[data-action="today"]').textContent, 'Aujourd’hui');
  assert.equal(card.querySelector('dialog').innerHTML.includes('__HA_CALENDAR_I18N_'), false);
  form.querySelector('[data-cancel]').click();
  assert.equal(card._refreshDialogLanguage, null);
  dom.window.close();
});

test('French validation and read-only editing messages are localized', async () => {
  const { card, dom } = setup();
  await loadEditableEvent(card);
  card.hass = { ...card.hass, locale: { language: 'fr' } };
  assert.throws(() => card._eventServiceData({ ...seriesValues(), entity: 'calendar.work', summary: '' }), /Saisissez un titre/);
  assert.throws(() => card._eventServiceData({ ...seriesValues(), entity: 'calendar.work', end: '2026-11-14T09:00' }), /La fin doit être/);
  card.hass.states['calendar.work'].attributes.supported_features = 1;
  card.querySelector('[data-event-index]').click();
  assert.equal(card.querySelector('h2').textContent, 'Modifier l’événement');
  assert.match(card.querySelector('[data-edit-status]').textContent, /ne permet pas la modification/);
  assert.equal(card.querySelector('[type="submit"]').textContent, 'Enregistrer les modifications');
  dom.window.close();
});

test('an already prepared series can switch language and save without losing the plan', async () => {
  const { card, window, dom } = setup();
  addCalendar(card, 'calendar.family', true);
  const writes = [];
  card.hass.callService = async (_domain, _service, data) => writes.push(data);
  card.loadEvents = async () => {};
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.summary.value = 'Tennis';
  form.querySelector('[name="destination"][value="calendar.family"]').click();
  form.querySelector('[data-plan]').click();
  await tick();
  card.hass = { ...card.hass, locale: { language: 'fr' } };
  assert.ok(card.querySelector('[data-preview]').textContent.includes('événements à créer'));
  assert.equal(form.querySelector('[type="submit"]').textContent, 'Créer (2)');
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(writes.length, 2);
  assert.equal(writes[0].summary, 'Tennis');
  assert.equal(card.querySelector('dialog'), null);
  dom.window.close();
});

test('displayed validation errors change language while preserving the entered title', async () => {
  const { card, window, dom } = setup();
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.summary.value = '  ';
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(card.querySelector('[data-error]').textContent, 'Enter an event title.');
  card.hass = { ...card.hass, locale: { language: 'fr' } };
  assert.equal(card.querySelector('[data-error]').textContent, 'Saisissez un titre pour l’événement.');
  assert.equal(form.elements.summary.value, '  ');
  dom.window.close();
});

test('a real Create click ignores invalid repeat fields after repeating is switched off', async () => {
  const { card, window, dom } = setup();
  card.hass = { ...card.hass, locale: { language: 'fr' } };
  let writes = 0;
  card.hass.callService = async () => { writes++; };
  card.loadEvents = async () => {};
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.summary.value = 'Test';
  form.elements.recurrence.value = 'weekly';
  form.elements.recurrence.dispatchEvent(new window.Event('change', { bubbles: true }));
  form.elements.interval.value = '0';
  form.elements.recurrence.value = 'none';
  form.elements.recurrence.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(form.elements.interval.disabled, true);
  assert.equal(form.elements.until.disabled, true);
  assert.equal(form.elements.holidayCalendar.disabled, true);
  form.querySelector('[type="submit"]').click();
  await tick();
  assert.equal(writes, 1);
  assert.equal(card.querySelector('dialog'), null);
  dom.window.close();
});

test('a real Create click with a missing required field shows a localized error', async () => {
  const { card, dom } = setup();
  card.hass = { ...card.hass, locale: { language: 'fr' } };
  card._openEventDialog();
  const form = card.querySelector('form');
  form.querySelector('[type="submit"]').click();
  assert.equal(card.querySelector('[data-error]').hidden, false);
  assert.match(card.querySelector('[data-error]').textContent, /Renseignez le champ obligatoire/);
  assert.match(card.querySelector('[data-error]').textContent, /Titre/);
  assert.equal(form.elements.summary.getAttribute('aria-invalid'), 'true');
  assert.equal(dom.window.document.activeElement, form.elements.summary);
  dom.window.close();
});

test('active repeat validation is visible and prevents writes instead of silently blocking Create', () => {
  const { card, window, dom } = setup();
  card.hass = { ...card.hass, locale: { language: 'fr' } };
  let writes = 0;
  card.hass.callService = async () => { writes++; };
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.summary.value = 'Lesson';
  form.elements.recurrence.value = 'weekly';
  form.elements.recurrence.dispatchEvent(new window.Event('change', { bubbles: true }));
  form.elements.interval.value = '0';
  form.querySelector('[type="submit"]').click();
  assert.match(card.querySelector('[data-error]').textContent, /L’intervalle de répétition doit/);
  assert.equal(writes, 0);
  form.elements.interval.value = '1';
  form.elements.until.value = '';
  form.querySelector('[type="submit"]').click();
  assert.match(card.querySelector('[data-error]').textContent, /Répéter jusqu’au/);
  assert.equal(dom.window.document.activeElement, form.elements.until);
  assert.equal(writes, 0);
  dom.window.close();
});

test('creating multiple-calendar events by actual button clicks explains the preview step', async () => {
  const { card, window, dom } = setup();
  addCalendar(card, 'calendar.family', true);
  card.hass = { ...card.hass, locale: { language: 'fr' } };
  let writes = 0;
  card.hass.callService = async () => { writes++; };
  card.loadEvents = async () => {};
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.summary.value = 'Lesson';
  form.querySelector('[name="destination"][value="calendar.family"]').click();
  form.querySelector('[type="submit"]').click();
  await tick();
  assert.equal(writes, 0);
  assert.equal(card.querySelector('[data-preview]').hidden, false);
  assert.match(card.querySelector('[data-progress]').textContent, /Vérifiez l’aperçu/);
  form.querySelector('[type="submit"]').click();
  await tick();
  assert.equal(writes, 2);
  dom.window.close();
});

test('moving the start keeps the previously selected event duration', () => {
  const { card, window, dom } = setup();
  card._openEventDialog();
  const form = card.querySelector('form');
  const start = form.elements.start, end = form.elements.end;
  start.value = '2026-11-11T16:00';
  start.dispatchEvent(new window.Event('input', { bubbles: true }));
  end.value = '2026-11-11T17:30';
  end.dispatchEvent(new window.Event('input', { bubbles: true }));
  start.value = '2026-11-14T16:00';
  start.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(end.value, '2026-11-14T17:30');
  start.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(end.value, '2026-11-14T17:30');
  dom.window.close();
});

test('moving an all-day range preserves calendar-day duration across DST', () => {
  const { card, dom } = setup();
  assert.equal(card._moveEventEnd('2027-03-26', '2027-03-28', '2027-03-27', true), '2027-03-29');
  assert.equal(card._moveEventEnd('2027-03-26T16:00', '2027-03-26T17:30', '2027-03-28T16:00', false), '2027-03-28T17:30');
  assert.equal(card._moveEventEnd('2026-11-11T23:00', '2026-11-12T01:00', '2026-11-14T23:00', false), '2026-11-15T01:00');
  dom.window.close();
});

test('emoji-only events can be created from a real Create click', async () => {
  const { card, dom } = setup();
  card.hass = { ...card.hass, locale: { language: 'fr' } };
  let saved;
  card.hass.callService = async (_domain, _service, data) => { saved = data; };
  card.loadEvents = async () => {};
  card._openEventDialog();
  const form = card.querySelector('form');
  form.querySelector('[data-icon-choice="mdi:tennis-ball"]').click();
  assert.equal(form.elements.summary.value, '🎾');
  form.querySelector('[type="submit"]').click();
  await tick();
  assert.equal(saved.summary, '🎾');
  assert.equal(card.querySelector('dialog'), null);
  dom.window.close();
});

test('emoji-only events with different icons stay separate while identical copies merge', () => {
  const { card, dom } = setup();
  const base = { start: new Date(2026, 10, 11, 10), end: new Date(2026, 10, 11, 11), summary: '' };
  const events = card._mergeDuplicateEvents([{ ...base, eventIcon: 'mdi:tennis-ball' }, { ...base, eventIcon: 'mdi:music' }, { ...base, eventIcon: 'mdi:tennis-ball' }]);
  assert.equal(events.length, 2);
  card._events = events;
  card.render();
  assert.ok(card.querySelector('[data-event-index]').getAttribute('aria-label').includes('🎾'));
  dom.window.close();
});

test('invalid end dates show an inline French explanation next to the field', () => {
  const { card, dom } = setup();
  card.hass = { ...card.hass, locale: { language: 'fr' } };
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.summary.value = '🎾';
  form.elements.start.value = '2026-11-14T16:00';
  form.elements.end.value = '2026-11-11T17:30';
  form.querySelector('[data-plan]').click();
  assert.equal(form.elements.end.getAttribute('aria-invalid'), 'true');
  assert.match(form.elements.end.nextElementSibling.textContent, /La fin doit être postérieure au début/);
  assert.equal(dom.window.document.activeElement, form.elements.end);
  dom.window.close();
});

test('dialog columns keep event fields, planning and persistent actions in separate sections', () => {
  const { card, dom } = setup();
  card._openEventDialog();
  const form = card.querySelector('form');
  assert.ok(form.elements.summary.closest('[data-event-fields]'));
  assert.ok(form.elements.recurrence.closest('[data-planning-section]'));
  assert.ok(form.querySelector('[name="destination"]').closest('.calendar-choice-list'));
  assert.equal(form.querySelector('[data-dialog-body]').contains(form.querySelector('[type="submit"]')), false);
  assert.ok(form.querySelector('[type="submit"]').closest('[data-dialog-actions]'));
  assert.match(form.querySelector('[data-card-version]').textContent, /2026\.12\.01\.1/);
  dom.window.close();
});

function installNonIterableFormCollection(window) {
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLFormElement.prototype, 'elements');
  let iterationAttempts = 0;
  Object.defineProperty(window.HTMLFormElement.prototype, 'elements', {
    configurable: true,
    get() {
      const native = descriptor.get.call(this);
      const collection = { length: native.length, item(index) { return this[index] || null; } };
      for (let index = 0; index < native.length; index++) {
        const control = native.item(index);
        collection[index] = control;
        if (control.name && !['length', 'item', 'namedItem'].includes(control.name)) collection[control.name] = native.namedItem(control.name);
      }
      collection.namedItem = name => collection[name] || null;
      collection[window.Symbol.iterator] = () => { iterationAttempts++; throw new Error('Method not implemented.'); };
      return collection;
    }
  });
  return () => iterationAttempts;
}

test('Home Assistant non-iterable form collection supports preview and creation', async () => {
  const { card, window, dom } = setup();
  const iterations = installNonIterableFormCollection(window);
  card.hass = { ...card.hass, locale: { language: 'fr' } };
  let writes = 0;
  card.hass.callService = async () => { writes++; };
  card.loadEvents = async () => {};
  card._openEventDialog();
  const form = card.querySelector('form');
  form.elements.summary.value = '🎾';
  await form.querySelector('[data-plan]').onclick();
  assert.equal(card.querySelector('[data-preview]').hidden, false);
  assert.equal(form.querySelector('[type="submit"]').disabled, false);
  form.querySelector('[type="submit"]').click();
  await tick();
  assert.equal(writes, 1);
  assert.equal(iterations(), 0);
  assert.equal(card.querySelector('dialog'), null);
  dom.window.close();
});

test('editing also supports Home Assistant non-iterable form collection', async () => {
  const { card, window, dom } = setup();
  const updates = await loadEditableEvent(card);
  const iterations = installNonIterableFormCollection(window);
  card.querySelector('[data-event-index]').click();
  const form = card.querySelector('form');
  form.elements.summary.value = 'Changed';
  form.elements.summary.dispatchEvent(new window.Event('input', { bubbles: true }));
  form.querySelector('[type="submit"]').click();
  await tick();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].event.summary, 'Changed');
  assert.equal(iterations(), 0);
  dom.window.close();
});

test('two-week view loads this Monday through the end of next Sunday', async () => {
  const { card, dom } = setup();
  card.setConfig({ view: 'two-weeks', calendars: [{ entity: 'calendar.work' }] });
  card._setActiveDate(new Date(2026, 10, 11));
  const range = card._getViewRange();
  assert.equal(card._localDateValue(range.start, true), '2026-11-09');
  assert.equal(card._localDateValue(range.end, true), '2026-11-23');
  let query;
  card.hass.callApi = async (_method, path) => { query = new URL(path, 'https://ha.test'); return []; };
  await card.loadEvents(true);
  assert.equal(query.searchParams.get('start'), range.start.toISOString());
  assert.equal(query.searchParams.get('end'), range.end.toISOString());
  assert.ok(card._getHeaderLabel().includes(card._formatDateLabel(new Date(2026, 10, 22))));
  dom.window.close();
});

test('two-week view shows separate weeks and events from both weeks with localized controls', async () => {
  const { card, dom } = setup();
  card.setConfig({ view: 'two-weeks', calendars: [{ entity: 'calendar.work' }] });
  card.hass.callApi = async () => [
    { uid: 'first', summary: 'This week', start: '2026-11-11T10:00:00', end: '2026-11-11T11:00:00' },
    { uid: 'second', summary: 'Next week', start: '2026-11-18T10:00:00', end: '2026-11-18T11:00:00' }
  ];
  await card.loadEvents(true);
  const first = card.querySelector('[data-week-offset="0"]');
  const second = card.querySelector('[data-week-offset="1"]');
  assert.equal(first.firstElementChild.children.length, 7);
  assert.equal(second.firstElementChild.children.length, 7);
  assert.ok(first.textContent.includes('This week'));
  assert.equal(first.textContent.includes('Next week'), false);
  assert.ok(second.textContent.includes('Next week'));
  for (const [language, label] of [['en', '2 weeks'], ['ru', '2 недели'], ['fr', '2 semaines']]) {
    card.hass = { ...card.hass, locale: { language } };
    assert.equal(card.querySelector('[data-view="two-weeks"]').textContent, label);
  }
  dom.window.close();
});

test('two-week navigation crosses year boundaries and Today returns to the current week', () => {
  const { card, dom } = setup();
  card._setView('two-weeks');
  card._setActiveDate(new Date(2026, 11, 31));
  card.loadEvents = async () => {};
  assert.equal(card._localDateValue(card._getViewRange().start, true), '2026-12-28');
  assert.equal(card._localDateValue(card._getViewRange().end, true), '2027-01-11');
  card._shiftRange(1);
  assert.equal(card._localDateValue(card._getViewRange().start, true), '2027-01-11');
  card._shiftRange(-1);
  assert.equal(card._localDateValue(card._getViewRange().start, true), '2026-12-28');
  card._goToday();
  assert.equal(card._getViewRange().start.getTime(), card._getWeekStart(new Date()).getTime());
  dom.window.close();
});

test('absence check includes both selected days and excludes touching boundaries', async () => {
  const { card, dom } = setup();
  const calls = [];
  const event = (summary, start, end) => ({ summary, start: { dateTime: start }, end: { dateTime: end } });
  card._hass.callApi = async (_method, path) => {
    calls.push(path);
    return [
      event('Before', '2026-11-09T12:00', '2026-11-11T00:00'),
      event('After', '2026-11-14T00:00', '2026-11-14T01:00'),
      event('Last evening', '2026-11-13T23:00', '2026-11-14T00:00'),
      event('Spanning', '2026-11-10T12:00', '2026-11-15T12:00'),
      { summary: 'All day', start: { date: '2026-11-12' }, end: { date: '2026-11-13' } }
    ];
  };
  const report = await card._checkAbsence('2026-11-11', '2026-11-13', ['calendar.readonly', 'calendar.readonly']);
  assert.deepEqual(Array.from(report.events, e => e.summary), ['Spanning', 'All day', 'Last evening']);
  assert.equal(report.failures.length, 0);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].startsWith('calendars/calendar.readonly?'));
  const query = new URLSearchParams(calls[0].split('?')[1]);
  assert.equal(query.get('start'), new Date(2026, 10, 11).toISOString());
  assert.equal(query.get('end'), new Date(2026, 10, 14).toISOString());
  dom.window.close();
});

test('absence check permits a single day, validates dates, and reports unreadable calendars', async () => {
  const { card, dom } = setup();
  let requests = 0;
  card._hass.callApi = async (_method, path) => {
    requests++;
    if (path.includes('calendar.readonly?')) throw new Error('Access denied');
    return [];
  };
  for (const [first, last, entities] of [
    ['2026-11-12', '2026-11-11', ['calendar.work']],
    ['2026-02-30', '2026-03-01', ['calendar.work']],
    ['', '', ['calendar.work']],
    ['2026-11-11', '2026-11-11', []]
  ]) await assert.rejects(card._checkAbsence(first, last, entities));
  assert.equal(requests, 0);
  card._hass.states['calendar.offline'] = { state: 'unavailable', attributes: {} };
  const report = await card._checkAbsence('2026-11-11', '2026-11-11', ['calendar.work', 'calendar.readonly', 'calendar.offline']);
  assert.equal(report.events.length, 0);
  assert.equal(report.failures.length, 2);
  assert.equal(report.failures[0].message, 'Access denied');
  assert.equal(card._localDateValue(report.end, true), '2026-11-12');
  dom.window.close();
});

test('absence dialog lists conflicts from selected calendars, escapes content and clears stale results', async () => {
  const { card, window, dom } = setup();
  const requests = [];
  card._hass.callApi = async (_method, path) => {
    requests.push(path);
    return [{ summary: '<img src=x onerror=alert(1)>', start: { date: '2026-11-11' }, end: { date: '2026-11-12' } }];
  };
  card.querySelector('[data-action="check-absence"]').click();
  const form = card.querySelector('dialog form');
  form.querySelector('[value="calendar.work"]').click();
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  const result = card.querySelector('[data-absence-results]');
  assert.equal(requests.length, 1);
  assert.ok(requests[0].includes('calendar.readonly?'));
  assert.equal(result.querySelectorAll('li').length, 1);
  assert.ok(result.textContent.includes('<img src=x onerror=alert(1)>'));
  assert.ok(result.textContent.includes('calendar.readonly'));
  assert.equal(result.querySelector('img'), null);
  assert.equal(card.querySelector('[data-create-absence]').hidden, false);
  form.elements.lastDay.value = '2026-11-14';
  form.elements.lastDay.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(result.hidden, true);
  assert.equal(card.querySelector('[data-create-absence]').hidden, true);
  dom.window.close();
});

test('absence dialog shows incomplete checks without claiming the period is clear', async () => {
  const { card, window, dom } = setup();
  card._hass.callApi = async () => { throw new Error('<Access denied>'); };
  card._openAbsenceDialog();
  card.querySelector('dialog form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  const result = card.querySelector('[data-absence-results]');
  assert.ok(result.textContent.includes('incomplete'));
  assert.ok(result.textContent.includes('<Access denied>'));
  assert.ok(!result.textContent.includes('No overlapping'));
  assert.equal(result.querySelector('access'), null);
  dom.window.close();
});

test('absence dates carry into an unsaved multi-day event with an exclusive end', async () => {
  const { card, window, dom } = setup();
  let writes = 0;
  card._hass.callApi = async () => [];
  card._hass.callService = async () => { writes++; };
  card._openAbsenceDialog();
  const form = card.querySelector('dialog form');
  form.elements.firstDay.value = '2026-12-22';
  form.elements.lastDay.value = '2026-12-24';
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.ok(card.querySelector('[data-absence-results]').textContent.includes('No overlapping'));
  card.querySelector('[data-create-absence]').click();
  const eventForm = card.querySelector('dialog form');
  assert.equal(eventForm.elements.allDay.checked, true);
  assert.equal(eventForm.elements.start.value, '2026-12-22');
  assert.equal(eventForm.elements.end.value, '2026-12-25');
  assert.equal(eventForm.elements.summary.value, '');
  assert.equal(writes, 0);
  dom.window.close();
});

test('absence check works with read-only calendars and translates an open report', async () => {
  const { card, window, dom } = setup();
  card.setConfig({ calendars: [{ entity: 'calendar.readonly' }] });
  card._hass.callApi = async () => [];
  card.render();
  assert.equal(card.querySelector('[data-action="add"]').disabled, true);
  card.querySelector('[data-action="check-absence"]').click();
  card.querySelector('dialog form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(card.querySelector('[data-create-absence]').hidden, true);
  card.hass = { ...card._hass, locale: { language: 'ru' } };
  assert.ok(card.querySelector('dialog h2').textContent.includes('Что я пропущу?'));
  assert.ok(card.querySelector('[data-absence-results]').textContent.includes('нет событий'));
  assert.equal(card.querySelector('input[name="firstDay"]').value, '2026-11-11');
  dom.window.close();
});

test('absence day boundaries follow local calendar days across daylight saving changes', async () => {
  const { card, dom } = setup();
  card._hass.callApi = async () => [];
  for (const [first, last] of [['2026-03-29', '2026-03-30'], ['2026-10-25', '2026-10-26']]) {
    const report = await card._checkAbsence(first, first, ['calendar.work']);
    assert.equal(card._localDateValue(report.start, true), first);
    assert.equal(card._localDateValue(report.end, true), last);
    if (process.env.TZ === 'Europe/Paris') {
      assert.equal((report.end - report.start) / 3600000, first.includes('03-29') ? 23 : 25);
    }
  }
  dom.window.close();
});
