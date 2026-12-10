import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openBrowser, startProcess } from './browser.mjs';

async function startDayTrack(t) {
  const server = startProcess(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0' },
  }, /DayTrack is ready at (http:\/\/127\.0\.0\.1:\d+)\r?\n/);
  t.after(() => server.stop());
  const url = await server.ready;
  assert.notEqual(new URL(url).port, '4173');
  return url;
}

async function openDayTrack(t, ...beforeLoad) {
  const url = await startDayTrack(t);
  const page = await openBrowser(t);
  for (const action of beforeLoad) await page.beforeLoad(action);
  await page.setViewport(1440, 900);
  await page.navigate(url);
  return page;
}

async function settle(page) {
  await page.evaluate(async () => {
    const loading = document.querySelector('#sound-loading');
    if (!loading.hidden) {
      await new Promise((resolve) => {
        const observer = new MutationObserver(() => {
          if (!loading.hidden) return;
          observer.disconnect();
          resolve();
        });
        observer.observe(loading, { attributeFilter: ['hidden'] });
      });
    }
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

test('today starts centered with 21 dated dots, and year labels and touch swipes work on a phone', async (t) => {
  const page = await openDayTrack(t, () => {
    const NativeDate = Date;
    window.Date = class extends NativeDate {
      constructor(...args) {
        if (args.length) super(...args);
        else super(2026, 11, 31, 12);
      }
    };
  });
  await page.setReducedMotion('reduce');
  await settle(page);
  const desktop = await page.evaluate(() => {
    const days = [...document.querySelectorAll('.day')];
    const today = document.querySelector('[aria-current="date"]');
    const bounds = today.getBoundingClientRect();
    return {
      count: days.length, today: today.textContent, center: bounds.left + bounds.width / 2,
      first: days[0].textContent, last: days.at(-1).textContent,
      years: [...document.querySelectorAll('.year')].filter((year) => Number(year.style.opacity) > 0)
        .map((year) => [year.textContent, year.getBoundingClientRect().left]),
    };
  });
  assert.equal(desktop.count, 21);
  assert.equal(desktop.center, 720);
  assert.equal(desktop.first, 'Dec 21st');
  assert.equal(desktop.today, 'Dec 31st');
  assert.equal(desktop.last, 'Jan 10th');
  assert.deepEqual(desktop.years.map(([year]) => year), ['2026', '2027']);
  assert.ok(desktop.years[0][1] < desktop.years[1][1]);

  await page.setViewport(390, 844);
  await settle(page);
  const before = await page.evaluate(() => {
    const stage = document.querySelector('#timeline').getBoundingClientRect();
    return {
      dots: document.querySelectorAll('.day').length, y: Math.round(stage.top + stage.height / 2),
      above: Math.round(stage.top - 18), below: Math.round(stage.bottom + 26),
    };
  });
  assert.ok(before.dots >= 5 && before.dots <= 9);
  await page.swipe(320, 65, before.y);
  await settle(page);
  const swiped = await page.evaluate(() => ({
    centered: document.querySelector('.day[tabindex="0"]').dataset.date,
    todayShortcut: !document.querySelector('#back-today').hidden,
    drawerClosed: document.querySelector('#day-drawer').hidden,
  }));
  assert.equal(swiped.centered, '2027-01-05');
  assert.equal(swiped.todayShortcut, true);
  assert.equal(swiped.drawerClosed, true);
  await page.evaluate(() => document.querySelector('.day[tabindex="0"]').click());
  assert.equal(await page.evaluate(() => document.querySelector('#day-content').innerText.trim()), 'Upcoming');
  await page.evaluate(() => document.querySelector('#back-today').click());
  await settle(page);
  assert.equal(await page.evaluate(() => document.querySelector('.day[tabindex="0"]').dataset.date), '2026-12-31');
  await page.swipe(250, 46, before.above);
  await settle(page);
  assert.equal(await page.evaluate(() => document.querySelector('.day[tabindex="0"]').dataset.date), '2027-01-04');
  await page.swipe(46, 250, before.below);
  await settle(page);
  assert.equal(await page.evaluate(() => document.querySelector('.day[tabindex="0"]').dataset.date), '2026-12-31');
});

test('Today swipes back from either direction and finishes long trips within two seconds', async (t) => {
  const page = await openDayTrack(t, controlTimelineEffects);
  await page.setReducedMotion('no-preference');
  await settle(page);
  const trips = await page.evaluate(async () => {
    const stage = document.querySelector('#timeline');
    const shortcut = document.querySelector('#back-today');
    const currentDay = () => document.querySelector('[aria-current="date"]');
    const today = Date.parse(currentDay().dataset.date);
    const { left, width } = stage.getBoundingClientRect();
    const spacing = width / 21;
    const center = () => {
      const day = document.querySelector('.day');
      const bounds = day.getBoundingClientRect();
      const offset = (Date.parse(day.dataset.date) - today) / 86_400_000;
      return Math.round(offset + (left + width / 2 - bounds.left - bounds.width / 2) / spacing);
    };
    const frame = async (elapsed) => {
      window.advanceDayTrack(elapsed);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    };

    const results = [];
    for (const offset of [5, -500, 500]) {
      stage.dispatchEvent(new WheelEvent('wheel', { deltaX: offset * spacing, bubbles: true, cancelable: true }));
      for (let i = 0; i < 24; i++) await frame(45);
      const positions = [center()];
      shortcut.focus();
      shortcut.click();
      await frame(150);
      const shortcutVisible = !shortcut.hidden;
      positions.push(center());
      for (const elapsed of [350, 750, 750]) {
        await frame(elapsed);
        positions.push(center());
      }
      results.push({ positions, shortcutVisible, arrived: shortcut.hidden && document.activeElement === currentDay() });
    }
    return results;
  });

  assert.equal(trips[0].positions[0], 5);
  assert.ok(trips[0].positions[1] > 0 && trips[0].positions[1] < 5);
  assert.equal(trips[0].positions[2], 0);
  for (const [trip, direction] of [[trips[1], -1], [trips[2], 1]]) {
    const [start, early, moving, approaching] = trip.positions.map((position) => position * direction);
    assert.equal(start, 500);
    assert.ok(start > early && early > moving && moving > approaching && approaching > 0);
    assert.equal(trip.positions.at(-1), 0);
  }
  assert.ok(trips.every((trip) => trip.shortcutVisible && trip.arrived));
});

test('activities can be managed, logged, edited, deleted and reloaded on a phone', async (t) => {
  const page = await openDayTrack(t);
  await page.setViewport(390, 844);
  await page.setReducedMotion('reduce');
  await settle(page);
  const created = await page.evaluate(async () => {
    const find = (selector) => document.querySelector(selector);
    window.waitForDayTrack = async (test) => {
      for (let round = 0; round < 90; round++) {
        if (test()) return;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      throw new Error('DayTrack update did not finish');
    };
    window.createDayTrackActivity = async (name, unit) => {
      find('[aria-label="New activity"]')?.click();
      find('dialog input').value = name;
      if (unit) {
        find('dialog select').value = 'custom';
        find('dialog select').dispatchEvent(new Event('change'));
        find('dialog input[placeholder]').value = unit;
      }
      find('dialog [type="submit"]').click();
      await window.waitForDayTrack(() => find('[aria-label="Remove ' + name + '"]'));
    };
    const manage = find('#manage');
    manage.focus();
    manage.click();
    const firstActivity = {
      modal: find('dialog').matches(':modal'),
      title: find('#dialog-title').innerText,
      nameFocused: document.activeElement === find('dialog input'),
    };
    find('dialog .actions [type="button"]').click();
    const managerCancel = { closed: !find('dialog').open, focusRestored: document.activeElement === manage };
    manage.click();
    await window.createDayTrackActivity('Read', 'pages');
    await window.createDayTrackActivity('Stretch');
    const activityRows = [...document.querySelectorAll('dialog .activity-row')].map((row) => row.innerText.trim());
    find('#close-dialog').click();
    find('[aria-current="date"]').click();
    const logToggle = () => find('[aria-label="Log activity"]');
    const logForm = () => find('#day-content form');
    const emptyToday = {
      visible: logForm()?.checkVisibility(),
      expanded: logToggle().getAttribute('aria-expanded'),
      activity: logForm()?.querySelector('select').selectedOptions[0].text,
    };
    logForm().querySelector('.actions [type="button"]').click();
    const logCancel = { closed: !logForm(), focused: document.activeElement === logToggle() };
    logToggle().click();
    window.logDayTrackValue = async (name, amount) => {
      if (!logForm()) logToggle().click();
      const picker = find('#day-content select');
      picker.value = [...picker.options].find((option) => option.text === name).value;
      picker.dispatchEvent(new Event('change'));
      find('#day-content input').value = amount;
      find('#day-content [type="submit"]').click();
      await window.waitForDayTrack(() => !find('#day-content form'));
    };
    const originalY = find('[aria-current="date"]').getBoundingClientRect().top;
    await window.logDayTrackValue('Read', 4.5);
    await window.logDayTrackValue('Stretch', 20);
    const value = find('.log-value').textContent;
    find('.log-row').click();
    const controls = [...document.querySelectorAll('dialog .actions button')].map((control) => control.textContent);
    find('dialog input').value = '100';
    [...document.querySelectorAll('dialog .actions button')].find((control) => control.textContent === 'Cancel').click();
    const afterCancel = find('.log-value').textContent;
    const beforeEdit = find('[aria-current="date"]').getBoundingClientRect().top;
    const today = find('[aria-current="date"]');
    today.previousElementSibling.click();
    const emptyPast = logForm()?.checkVisibility();
    await window.logDayTrackValue('Read', 12);
    await window.logDayTrackValue('Stretch', 25);
    today.click();
    find('.log-row').click();
    find('dialog input').value = '100';
    find('dialog [type="submit"]').click();
    await window.waitForDayTrack(() => !find('dialog').open);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return {
      firstActivity, managerCancel, emptyToday, logCancel, emptyPast,
      activityRows, value, controls, afterCancel, originalY, beforeEdit,
      afterEdit: find('[aria-current="date"]').getBoundingClientRect().top,
      graphColor: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
      viewport: { width: innerWidth, scrollWidth: document.documentElement.scrollWidth },
    };
  });
  assert.deepEqual(created.firstActivity, { modal: true, title: 'Add activity', nameFocused: true });
  assert.deepEqual(created.managerCancel, { closed: true, focusRestored: true });
  assert.deepEqual(created.emptyToday, { visible: true, expanded: 'true', activity: 'Choose an activity' });
  assert.deepEqual(created.logCancel, { closed: true, focused: true });
  assert.equal(created.emptyPast, true);
  assert.deepEqual(created.activityRows, ['Read\npages', 'Stretch\nmin']);
  assert.equal(created.value, '4.5 pages');
  assert.deepEqual(created.controls, ['Delete', 'Cancel', 'Save']);
  assert.equal(created.afterCancel, created.value);
  assert.ok(created.beforeEdit < created.originalY);
  assert.ok(created.afterEdit < created.beforeEdit);
  assert.notEqual(created.graphColor, 'rgb(155, 250, 226)');
  assert.equal(created.viewport.width, created.viewport.scrollWidth);

  await page.reload();
  await settle(page);
  const persisted = await page.evaluate(() => {
    const find = (selector) => document.querySelector(selector);
    find('[aria-current="date"]').click();
    const formInitiallyClosed = !find('#day-content form');
    find('[aria-label="Log activity"]').click();
    const note = find('#day-content .inline-note');
    const add = find('#day-content .activity-shortcut');
    return {
      formInitiallyClosed,
      values: [...document.querySelectorAll('.log-value')].map((value) => value.textContent),
      message: note.innerText,
      addText: add.innerText,
      addFocused: document.activeElement === add,
    };
  });
  assert.equal(persisted.formInitiallyClosed, true);
  assert.deepEqual(persisted.values, ['100 pages', '20 min']);
  assert.equal(persisted.message, 'All activities are logged for this day.');
  assert.equal(persisted.addText, 'Add activity');
  assert.equal(persisted.addFocused, true);

  const manager = await page.evaluate(() => {
    document.querySelector('#day-content .activity-shortcut').click();
    return {
      open: document.querySelector('dialog').matches(':modal'),
      title: document.querySelector('#dialog-title').innerText,
      activities: [...document.querySelectorAll('dialog .activity-name')].map((name) => name.innerText),
    };
  });
  assert.deepEqual(manager, { open: true, title: 'Activities', activities: ['Read', 'Stretch'] });

  const removed = await page.evaluate(async () => {
    const find = (selector) => document.querySelector(selector);
    const today = find('[aria-current="date"]');
    const yesterday = today.previousElementSibling;
    const olderDay = yesterday.previousElementSibling;
    const positions = () => [olderDay, yesterday, today].map((day) => day.getBoundingClientRect().top);
    const before = positions();
    const remaining = () => [...document.querySelectorAll('.log-value')].map((value) => value.textContent);
    const choose = (text) => [...document.querySelectorAll('dialog .actions button')].find((button) => button.textContent === text);
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    find('[aria-label="Remove Read"]').click();
    const confirmation = find('#dialog-title').textContent;
    assertOnCancel();
    function assertOnCancel() {
      choose('Cancel').click();
      if (!find('[aria-label="Remove Read"]')) throw new Error('Cancel removed the activity');
    }
    find('[aria-label="Remove Read"]').click();
    choose('Remove').click();
    for (let tries = 0; find('#dialog-title').textContent !== 'Activities'; tries++) {
      if (tries === 90) throw new Error('Activity removal did not finish');
      await nextFrame();
    }
    find('#close-dialog').click();
    await nextFrame();
    const afterRemoveActivity = positions();
    const surviving = remaining();
    yesterday.click();
    const pastLogs = remaining();
    find('.log-row').click();
    choose('Delete').click();
    for (let tries = 0; find('dialog').open; tries++) {
      if (tries === 90) throw new Error('Log removal did not finish');
      await nextFrame();
    }
    await nextFrame();
    const formAfterDelete = find('#day-content form')?.checkVisibility();
    return { before, afterRemoveActivity, surviving, pastLogs, afterRemoveLog: positions(), remaining: remaining(), confirmation, formAfterDelete };
  });
  assert.equal(removed.confirmation, 'Remove Read?');
  assert.deepEqual(removed.afterRemoveActivity, removed.before);
  assert.deepEqual(removed.surviving, ['20 min']);
  assert.deepEqual(removed.pastLogs, ['25 min']);
  assert.ok(removed.afterRemoveLog[1] > removed.afterRemoveActivity[1]);
  assert.equal(removed.afterRemoveLog[0], removed.afterRemoveActivity[0]);
  assert.equal(removed.afterRemoveLog[2], removed.afterRemoveActivity[2]);
  assert.deepEqual(removed.remaining, []);
  assert.equal(removed.formAfterDelete, true);

  await page.reload();
  await settle(page);
  const finalState = await page.evaluate(() => {
    const today = document.querySelector('[aria-current="date"]');
    const yesterday = today.previousElementSibling;
    const heights = [yesterday.previousElementSibling, yesterday, today].map((day) => day.getBoundingClientRect().top);
    yesterday.click();
    const pastLogs = document.querySelectorAll('.log-row').length;
    today.click();
    const todayLogs = [...document.querySelectorAll('.log-value')].map((value) => value.textContent);
    document.querySelector('#manage').click();
    return {
      heights, pastLogs, todayLogs,
      activities: [...document.querySelectorAll('dialog .activity-name')].map((row) => row.textContent),
    };
  });
  assert.deepEqual(finalState.heights, removed.afterRemoveLog);
  assert.equal(finalState.pastLogs, 0);
  assert.deepEqual(finalState.todayLogs, ['20 min']);
  assert.deepEqual(finalState.activities, ['Stretch']);
});

test('deleting two middle logs leaves a level gap in the timeline after reload', async (t) => {
  const page = await openDayTrack(t, () => {
    if (!localStorage.getItem('daytrack.timeline.v1')) {
      localStorage.setItem('daytrack.timeline.v1', JSON.stringify({
        activities: [{ id: 'walk', text: 'Walking', type: 'minutes', unit: 'min', goals: [] }],
        days: {},
      }));
    }
  });
  await page.setReducedMotion('reduce');
  await settle(page);

  const positions = await page.evaluate(async () => {
    const find = (selector) => document.querySelector(selector);
    const days = [...document.querySelectorAll('.day')];
    const today = days.indexOf(find('[aria-current="date"]'));
    const loggedDays = days.slice(today - 6, today);
    const y = (day) => parseFloat(day.style.translate.split(' ')[1]);
    const heights = () => loggedDays.map(y);
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    async function until(done) {
      for (let tries = 0; !done(); tries++) {
        if (tries === 90) throw new Error('The log did not update');
        await frame();
      }
    }

    for (const day of loggedDays) {
      day.click();
      find('.inline-editor input').value = 20;
      find('.inline-editor [type="submit"]').click();
      await until(() => day.hasAttribute('data-work'));
    }
    const before = heights();
    for (const day of loggedDays.slice(2, 4)) {
      day.click();
      find('.log-row').click();
      find('dialog .log-delete').click();
      await until(() => !day.hasAttribute('data-work'));
    }
    return { before, after: heights(), baseline: y(days[today]) };
  });

  assert.ok(positions.before.every((height) => height < positions.baseline));
  const expected = [...positions.before];
  expected[2] = expected[3] = positions.baseline;
  assert.deepEqual(positions.after, expected);

  await page.reload();
  await settle(page);
  const reloaded = await page.evaluate(() => {
    const days = [...document.querySelectorAll('.day')];
    const today = days.indexOf(document.querySelector('[aria-current="date"]'));
    const loggedDays = days.slice(today - 6, today);
    const coordinates = loggedDays.map((day) => day.style.translate.split(' ').map(parseFloat));
    const [left, right] = coordinates.slice(2, 4);
    const x = Math.round((left[0] + right[0]) / 2);
    const y = Math.round(parseFloat(days[today].style.translate.split(' ')[1]));
    const context = document.querySelector('#graph').getContext('2d');
    const pixels = context.getImageData(x - 1, y - 1, 3, 3).data;
    const lineAlpha = Math.max(...pixels.filter((_, index) => index % 4 === 3));
    const values = loggedDays.map((day) => {
      day.click();
      return document.querySelector('.log-value')?.textContent ?? null;
    });
    return { heights: coordinates.map(([, height]) => height), lineAlpha, values };
  });
  assert.deepEqual(reloaded.heights, expected);
  assert.ok(reloaded.lineAlpha > 90, 'The curve should run along the baseline between the empty days');
  assert.deepEqual(reloaded.values, ['20 min', '20 min', null, null, '20 min', '20 min']);
});

test('an empty day offers Add activity directly and opens logging with the new activity selected', async (t) => {
  const page = await openDayTrack(t);
  await page.setViewport(320, 640);
  await page.setReducedMotion('reduce');
  await settle(page);

  const flow = await page.evaluate(async () => {
    const find = (selector) => document.querySelector(selector);
    const bounds = (control) => {
      const { left, right, height } = control.getBoundingClientRect();
      return { left, right, height };
    };
    const waitFor = async (condition) => {
      for (let attempt = 0; !condition(); attempt++) {
        if (attempt === 90) throw new Error('DayTrack update did not finish');
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    };
    const add = () => find('#day-content .activity-shortcut');
    const editor = find('dialog');
    find('[aria-current="date"]').click();
    const empty = {
      label: add().innerText,
      visible: add().checkVisibility(),
      logToggle: Boolean(find('[aria-label="Log activity"]')),
    };
    add().focus();
    add().click();
    const title = find('#dialog-title').innerText;
    const nameFocused = document.activeElement === find('dialog input');
    find('dialog .actions [type="button"]').click();
    const returned = !editor.open && document.activeElement === add();

    add().click();
    find('dialog input').value = 'Hike';
    const measure = find('dialog select');
    measure.value = 'custom';
    measure.dispatchEvent(new Event('change'));
    const unitInput = find('dialog input[placeholder]');
    unitInput.value = 'km';
    const activityFields = [find('dialog input'), measure, unitInput].map(bounds);
    const titleLeft = find('#dialog-title').getBoundingClientRect().left;
    find('dialog [type="submit"]').click();
    await waitFor(() => !editor.open);

    const picker = find('#day-content select');
    const valueField = find('#day-content .amount-group');
    const amount = valueField.querySelector('input');
    const log = {
      activity: picker.selectedOptions[0].text,
      unit: valueField.querySelector('.unit').innerText,
      amountFocused: document.activeElement === amount,
      fields: [picker, valueField].map(bounds),
      viewport: { width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth },
    };
    amount.value = '2.5';
    find('#day-content [type="submit"]').click();
    await waitFor(() => Boolean(find('.log-value')));
    find('[aria-label="Log activity"]').click();
    const message = find('#day-content .inline-note').getBoundingClientRect();
    const shortcut = add().getBoundingClientRect();
    const allLogged = {
      label: add().innerText,
      underline: getComputedStyle(add()).textDecorationLine,
      hasIcon: Boolean(add().querySelector('svg')),
      besideMessage: shortcut.left >= message.right
        && Math.abs(shortcut.top + shortcut.height / 2 - (message.top + message.height / 2)) < 1,
      fitsDrawer: shortcut.right <= find('#day-content').getBoundingClientRect().right,
    };
    return { empty, title, nameFocused, returned, activityFields, titleLeft, log, allLogged };
  });
  assert.deepEqual(flow.empty, { label: 'Add activity', visible: true, logToggle: false });
  assert.equal(flow.title, 'Add activity');
  assert.equal(flow.nameFocused, true);
  assert.equal(flow.returned, true);
  assert.deepEqual(flow.activityFields, Array(3).fill(flow.activityFields[0]));
  assert.equal(flow.titleLeft, flow.activityFields[0].left);
  assert.equal(flow.log.activity, 'Hike');
  assert.equal(flow.log.unit, 'km');
  assert.equal(flow.log.amountFocused, true);
  assert.deepEqual(flow.log.fields[0], flow.log.fields[1]);
  assert.equal(flow.log.viewport.scrollWidth, flow.log.viewport.width);
  assert.deepEqual(flow.allLogged, {
    label: flow.empty.label, underline: 'underline', hasIcon: false, besideMessage: true, fitsDrawer: true,
  });

  await page.reload();
  await settle(page);
  const logs = await page.evaluate(() => {
    document.querySelector('[aria-current="date"]').click();
    return [...document.querySelectorAll('.log-row')].map((row) => row.innerText.trim());
  });
  assert.deepEqual(logs, ['Hike\n2.5 km']);
});

test('an activity can be created and reloaded over plain HTTP on a non-loopback hostname', async (t) => {
  const url = new URL(await startDayTrack(t));
  url.hostname = 'daytrack.test';
  const page = await openBrowser(t, '--no-proxy-server', '--host-resolver-rules=MAP daytrack.test 127.0.0.1');
  await page.navigate(url.href);
  await settle(page);
  assert.deepEqual(await page.evaluate(() => [isSecureContext, typeof crypto.randomUUID]), [false, 'undefined']);

  await page.evaluate(() => {
    document.querySelector('#manage').click();
    document.querySelector('dialog input').value = 'Reading';
    document.querySelector('dialog [type="submit"]').click();
  });
  await settle(page);
  const activityNames = () => page.evaluate(() => [...document.querySelectorAll('dialog .activity-name')]
    .map((name) => name.innerText));
  assert.deepEqual(await activityNames(), ['Reading']);

  await page.reload();
  await settle(page);
  await page.evaluate(() => document.querySelector('#manage').click());
  assert.deepEqual(await activityNames(), ['Reading']);
});

test('logging preselects the sole available activity or the last one created through the shortcut', async (t) => {
  const page = await openDayTrack(t);
  await page.setViewport(390, 844);
  await page.setReducedMotion('reduce');
  await settle(page);
  await page.evaluate(() => {
    const date = document.querySelector('[aria-current="date"]').dataset.date;
    localStorage.setItem('daytrack.timeline.v1', JSON.stringify({
      activities: [{ id: 'walk', text: 'Walk', type: 'minutes', unit: 'min', goals: [] }],
      days: { [date]: { values: { walk: { amount: 30, effort: .29 } } } },
    }));
  });
  await page.reload();
  await settle(page);

  const preselection = await page.evaluate(async () => {
    const find = (selector) => document.querySelector(selector);
    const selectedActivity = () => find('#day-content select').selectedOptions[0].text;
    async function addActivity(name, unit) {
      find('[aria-label="New activity"]').click();
      find('dialog input').value = name;
      if (unit) {
        const measure = find('dialog select');
        measure.value = 'custom';
        measure.dispatchEvent(new Event('change'));
        find('dialog input[placeholder]').value = unit;
      }
      find('dialog [type="submit"]').click();
      for (let attempt = 0; !find('[aria-label="Edit ' + name + '"]'); attempt++) {
        if (attempt === 90) throw new Error('Activity did not save');
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    }
    const today = find('[aria-current="date"]');
    today.previousElementSibling.click();
    const onlyActivity = {
      name: selectedActivity(),
      unit: find('#day-content .amount-group .unit').innerText,
      amountVisible: find('#day-content input').checkVisibility(),
    };
    today.click();
    find('[aria-label="Log activity"]').click();
    find('#day-content .activity-shortcut').click();
    await addActivity('Stretch');
    const first = selectedActivity();
    await addActivity('Read', 'pages');
    find('#close-dialog').click();
    const last = selectedActivity();
    const amount = find('#day-content input');
    const unit = find('#day-content .amount-group .unit').innerText;
    const amountVisible = amount.getClientRects().length > 0 && !amount.disabled;
    amount.value = '12';
    find('#day-content [type="submit"]').click();
    for (let attempt = 0; find('#day-content form'); attempt++) {
      if (attempt === 90) throw new Error('Log did not save');
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    find('[aria-label="Log activity"]').click();
    return { onlyActivity, first, last, unit, amountVisible, next: selectedActivity() };
  });
  assert.deepEqual(preselection, {
    onlyActivity: { name: 'Walk', unit: 'min', amountVisible: true },
    first: 'Stretch', last: 'Read', unit: 'pages', amountVisible: true, next: 'Stretch',
  });

  await page.reload();
  await settle(page);
  const logs = await page.evaluate(() => {
    document.querySelector('[aria-current="date"]').click();
    return [...document.querySelectorAll('.log-row')].map((row) => row.innerText.trim());
  });
  assert.deepEqual(logs, ['Walk\n30 min', 'Read\n12 pages']);
});

test('the day drawer and all dialogs share a width from phones to 4K', async (t) => {
  const page = await openDayTrack(t);
  await page.setReducedMotion('reduce');
  await settle(page);
  await page.evaluate(() => {
    const date = document.querySelector('[aria-current="date"]').dataset.date;
    localStorage.setItem('daytrack.timeline.v1', JSON.stringify({
      activities: [{ id: 'walk', text: 'Walk', type: 'minutes', unit: 'min', goals: [] }],
      days: { [date]: { values: { walk: { amount: 30, effort: .29 } } } },
    }));
  });
  await page.reload();

  const titles = ['Activities', 'Add activity', 'Edit activity', 'Remove Walk?', 'Walk'];
  const viewports = [
    { width: 3840, height: 2160, panelWidth: 340 },
    { width: 1440, height: 900, panelWidth: 340 },
    { width: 500, height: 844, panelWidth: 340 },
    { width: 320, height: 640, panelWidth: 292 },
  ];
  for (const { width, height, panelWidth } of viewports) {
    await page.setViewport(width, height);
    await settle(page);
    const layout = await page.evaluate(() => {
      const find = (selector) => document.querySelector(selector);
      const measure = () => [find('#dialog-title').innerText, find('dialog[open]').getBoundingClientRect().width];
      const cancel = () => find('dialog .actions [type="button"]').click();

      find('#manage').click();
      const results = [measure()];
      for (const label of ['New activity', 'Edit Walk', 'Remove Walk']) {
        find(`[aria-label="${label}"]`).click();
        results.push(measure());
        cancel();
      }
      find('#close-dialog').click();
      find('[aria-current="date"]').click();
      const drawerWidth = find('#day-drawer').getBoundingClientRect().width;
      find('.log-row').click();
      results.push(measure());
      find('#close-dialog').click();
      find('#close-day').click();
      return { dialogs: results, drawerWidth };
    });
    assert.deepEqual(layout, {
      dialogs: titles.map((title) => [title, panelWidth]),
      drawerWidth: panelWidth,
    });
  }
});

test('an activity edit keeps old logs and the open log editor leaves room to swipe on mobile', async (t) => {
  const page = await openDayTrack(t);
  await page.setViewport(390, 844);
  await page.setReducedMotion('reduce');
  await settle(page);
  const today = await page.evaluate(() => {
    const date = document.querySelector('[aria-current="date"]').dataset.date;
    localStorage.setItem('daytrack.timeline.v1', JSON.stringify({
      activities: [{
        id: 'walk', text: 'Walk', type: 'minutes', unit: 'min',
        goals: [{ id: 'weekly-walk', metric: 'minutes', amount: 60, repeat: 'weekly', start: date }],
      }],
      days: { [date]: { values: { walk: { amount: 30, effort: .29 } } } },
    }));
    return date;
  });
  await page.reload();
  await settle(page);
  const positions = await page.evaluate(async () => {
    const find = (selector) => document.querySelector(selector);
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    find('#manage').click();
    const edit = find('[aria-label="Edit Walk"]');
    const order = edit.nextElementSibling.getAttribute('aria-label');
    edit.click();
    const title = find('#dialog-title').textContent;
    const fields = [find('dialog input').value, find('dialog select').value];
    find('dialog input').value = 'Morning walk';
    find('dialog select').value = 'custom';
    find('dialog select').dispatchEvent(new Event('change'));
    find('dialog input[placeholder]').value = 'km';
    find('dialog [type="submit"]').click();
    for (let attempt = 0; !find('[aria-label="Edit Morning walk"]'); attempt++) {
      if (attempt === 90) throw new Error('Activity edit did not save');
      await frame();
    }
    find('#close-dialog').click();
    find('[aria-current="date"]').click();
    find('.log-row').click();
    find('dialog input').value = '42';
    const stage = find('#timeline').getBoundingClientRect();
    const drawer = find('#day-drawer').getBoundingClientRect();
    const editor = find('dialog').getBoundingClientRect();
    return {
      order, title, fields, stageHeight: stage.height, overlap: stage.bottom - drawer.top,
      stageSwipeY: Math.round(stage.top + stage.height * .44), editorSwipeY: Math.round(editor.top + 18),
      modeless: !find('dialog').matches(':modal'), unit: find('dialog .unit').textContent,
    };
  });
  assert.equal(positions.order, 'Remove Walk');
  assert.equal(positions.title, 'Edit activity');
  assert.deepEqual(positions.fields, ['Walk', 'minutes']);
  assert.ok(positions.stageHeight > 520 && positions.overlap >= 110);
  assert.equal(positions.modeless, true);
  assert.equal(positions.unit, 'min');

  await page.swipe(320, 65, positions.stageSwipeY);
  await settle(page);
  const centerAfterSwipe = await page.evaluate(() => document.querySelector('.day[tabindex="0"]').dataset.date);
  assert.notEqual(centerAfterSwipe, today);
  await page.swipe(280, 105, positions.editorSwipeY);
  await settle(page);
  const afterEditorSwipe = await page.evaluate(() => ({
    centered: document.querySelector('.day[tabindex="0"]').dataset.date,
    draft: document.querySelector('dialog[open] input').value,
  }));
  assert.deepEqual(afterEditorSwipe, { centered: centerAfterSwipe, draft: '42' });

  await page.swipe(6, 320, positions.editorSwipeY);
  await settle(page);
  const nextSwipe = await page.evaluate(() => ({
    centered: document.querySelector('.day[tabindex="0"]').dataset.date,
    draft: document.querySelector('dialog[open] input').value,
  }));
  assert.notEqual(nextSwipe.centered, centerAfterSwipe);
  assert.equal(nextSwipe.draft, '42');

  await page.evaluate(async () => {
    document.querySelector('dialog [type="submit"]').click();
    for (let attempt = 0; document.querySelector('dialog').open; attempt++) {
      if (attempt === 90) throw new Error('Log edit did not save');
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  });
  await page.reload();
  await settle(page);
  const reopened = await page.evaluate(() => {
    const find = (selector) => document.querySelector(selector);
    const today = find('[aria-current="date"]');
    today.click();
    const log = find('.log-row').innerText.trim();
    today.previousElementSibling.click();
    const picker = find('#day-content select');
    picker.selectedIndex = 1;
    picker.dispatchEvent(new Event('change'));
    const { activities } = JSON.parse(localStorage.getItem('daytrack.timeline.v1'));
    return { log, newUnit: find('#day-content .unit').textContent, goals: activities[0].goals };
  });
  assert.equal(reopened.log, 'Morning walk\n42 min');
  assert.equal(reopened.newUnit, 'km');
  assert.deepEqual(reopened.goals, [{ id: 'weekly-walk', metric: 'minutes', amount: 60, repeat: 'weekly', start: today }]);
});

test('a stale add form reports a conflict and keeps the saved log after reload', async (t) => {
  const page = await openDayTrack(t, () => {
    const key = 'daytrack.timeline.v1';
    if (localStorage.getItem(key) === null) {
      localStorage.setItem(key, JSON.stringify({
        activities: [{ id: 'walk', text: 'Walk', type: 'minutes', unit: 'min' }], days: {},
      }));
    }
  });
  await settle(page);
  await page.evaluate(async () => {
    const today = document.querySelector('[aria-current="date"]');
    today.click();
    document.querySelector('.inline-editor input').value = '45';
    const { journalStore } = await import('/journal-storage.js');
    await journalStore.addLog(today.dataset.date, 'walk', 30);
    document.querySelector('.inline-editor [type="submit"]').click();
  });
  await settle(page);
  assert.match(await page.evaluate(() => document.querySelector('.inline-editor [role="alert"]:not([hidden])')?.textContent),
    /already has a log/);

  await page.reload();
  await settle(page);
  assert.equal(await page.evaluate(() => {
    document.querySelector('[aria-current="date"]').click();
    return document.querySelector('.log-row .log-value').textContent;
  }), '30 min');
});

test('unreadable journals stay in local storage and can be loaded again after repair', async (t) => {
  const page = await openDayTrack(t, () => {
    const key = 'daytrack.timeline.v1';
    if (localStorage.getItem(key) === null) localStorage.setItem(key, '{broken');
  });
  await settle(page);
  const readState = () => page.evaluate(() => ({
    disabled: document.querySelector('#manage').disabled,
    error: document.querySelector('#journal-error:not([hidden]) [role="alert"]')?.textContent ?? null,
    saved: localStorage.getItem('daytrack.timeline.v1'),
  }));
  const error = 'Could not load your saved journal.';
  assert.deepEqual(await readState(), { disabled: true, error, saved: '{broken' });

  const invalidShape = '{"activities":[],"days":[]}';
  await page.evaluate(() => {
    localStorage.setItem('daytrack.timeline.v1', '{"activities":[],"days":[]}');
    document.querySelector('#retry-journal').click();
  });
  await settle(page);
  assert.deepEqual(await readState(), { disabled: true, error, saved: invalidShape });

  const repaired = await page.evaluate(() => {
    const today = document.querySelector('[aria-current="date"]');
    today.click();
    const saved = JSON.stringify({
      activities: [{ id: 'walk', text: 'Walk', type: 'minutes', unit: 'min' }],
      days: { [today.dataset.date]: { values: { walk: { amount: 30, effort: .29 } } } },
    });
    localStorage.setItem('daytrack.timeline.v1', saved);
    document.querySelector('#retry-journal').click();
    return saved;
  });
  await settle(page);
  assert.deepEqual(await readState(), { disabled: false, error: null, saved: repaired });
  assert.equal(await page.evaluate(() => document.querySelector('.log-row .log-value').textContent), '30 min');
});

function controlTimelineEffects() {
  let time = 1000;
  document.hasFocus = () => true;
  const frame = requestAnimationFrame;
  window.requestAnimationFrame = (callback) => frame(() => callback(time));
  performance.now = () => time;
  const interval = window.setInterval;
  window.setInterval = (callback, delay) => {
    if (delay !== 5000) return interval(callback, delay);
    window.traverse = (kind, rolls = []) => {
      const random = Math.random;
      let index = -1;
      Math.random = () => (++index === 0 ? (kind + .2) / 9 : rolls[index - 1] ?? (index === 1 ? .99 : .5));
      try {
        callback();
      } finally {
        Math.random = random;
      }
    };
  };
  window.advanceDayTrack = (duration) => { time += duration; };
  window.finishGlow = async () => {
    window.advanceDayTrack(10_000);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  };
  window.glowTravelTime = (path, start, end) => {
    let previous = path(start);
    let distance = 0;
    for (let step = 1; step <= 1200; step++) {
      const next = path(start + (end - start) * step / 1200);
      distance += Math.hypot(next[0] - previous[0], next[1] - previous[1]);
      previous = next;
    }
    return distance / .81;
  };
}

test('stationary frames skip duplicate paints and reuse the curve for color changes and effects', async (t) => {
  const page = await openDayTrack(t, controlTimelineEffects);
  await page.setReducedMotion('no-preference');
  await settle(page);
  const rendering = await page.evaluate(async () => {
    const canvas = document.querySelector('#graph');
    const context = canvas.getContext('2d');
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const waitForColorTick = () => new Promise((resolve) => setTimeout(() => requestAnimationFrame(resolve), 100));
    const today = document.querySelector('[aria-current="date"]');
    let paints = 0;
    let curve;
    let mostGradientStops = 0;
    const clear = context.clearRect.bind(context);
    const stroke = context.stroke.bind(context);
    const createGradient = context.createLinearGradient.bind(context);
    context.clearRect = (...args) => {
      paints++;
      clear(...args);
    };
    context.stroke = (...args) => {
      if (context.lineWidth === 18) curve = args[0];
      stroke(...args);
    };
    context.createLinearGradient = (x0, y0, x1, y1) => {
      const gradient = createGradient(x0, y0, x1, y1);
      if (x0 === 0 && x1 === canvas.width && y0 === 0 && y1 === 0) {
        const add = gradient.addColorStop.bind(gradient);
        let stops = 0;
        gradient.addColorStop = (...args) => {
          mostGradientStops = Math.max(mostGradientStops, ++stops);
          add(...args);
        };
      }
      return gradient;
    };

    today.click();
    await frame();
    const stationaryCurve = curve;
    const beforeIdle = paints;
    await waitForColorTick();
    const duplicatePaints = paints - beforeIdle;

    window.advanceDayTrack(1600);
    await waitForColorTick();
    const recolored = paints > beforeIdle && curve === stationaryCurve;

    const beforeWave = paints;
    window.traverse(0, [.29, .95]);
    window.advanceDayTrack(1980);
    await frame();
    const animated = paints > beforeWave && curve === stationaryCurve;

    today.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    window.advanceDayTrack(300);
    await frame();
    return { duplicatePaints, recolored, animated, mostGradientStops, panned: curve !== stationaryCurve };
  });
  assert.equal(rendering.duplicatePaints, 0);
  assert.equal(rendering.recolored, true);
  assert.equal(rendering.animated, true);
  assert.ok(rendering.mostGradientStops > 5 && rendering.mostGradientStops < 150, JSON.stringify(rendering));
  assert.equal(rendering.panned, true);
});

test('ambient effects pause out of focus and resume from the same frame', async (t) => {
  const page = await openDayTrack(t, controlTimelineEffects);
  await page.setReducedMotion('no-preference');
  await settle(page);
  const frames = await page.evaluate(async () => {
    const canvas = document.querySelector('#graph');
    const context = canvas.getContext('2d');
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const sample = () => {
      const { width, height } = canvas;
      const { data } = context.getImageData(0, Math.floor(height * .56), width, 1);
      const accent = document.documentElement.style.getPropertyValue('--accent');
      for (let x = 0; x < width; x++) {
        if (Math.abs(x - width / 2) < 12) continue;
        const i = x * 4;
        if (data[i] > 235 && data[i + 1] > 235 && data[i + 2] > 235 && data[i + 3] > 220) return { x, accent };
      }
      return { x: null, accent };
    };

    const idle = sample();
    window.traverse(0);
    window.advanceDayTrack(1400);
    await frame();
    const moving = sample();

    let focused = false;
    let hidden = false;
    document.hasFocus = () => focused;
    Object.defineProperty(document, 'hidden', { get: () => hidden });
    window.dispatchEvent(new Event('blur'));
    await frame();
    let redraws = 0;
    const clear = context.clearRect.bind(context);
    context.clearRect = (...args) => {
      redraws++;
      clear(...args);
    };
    window.advanceDayTrack(5000);
    window.traverse(1);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const unfocused = sample();

    hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    focused = true;
    window.dispatchEvent(new Event('focus'));
    window.advanceDayTrack(5000);
    await frame();
    const hiddenRedraws = redraws;
    const background = sample();

    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await frame();
    const returned = sample();
    window.advanceDayTrack(550);
    await frame();
    const resumed = sample();
    return { idle, moving, unfocused, background, hiddenRedraws, returned, resumed };
  });

  assert.equal(frames.idle.x, null);
  assert.ok(frames.moving.x > 0);
  assert.equal(frames.hiddenRedraws, 0);
  for (const still of [frames.unfocused, frames.background, frames.returned]) {
    assert.ok(still.x > 0 && Math.abs(still.x - frames.moving.x) < 5, JSON.stringify(frames));
    assert.equal(still.accent, frames.moving.accent);
  }
  assert.ok(frames.resumed.x > frames.moving.x + 200, JSON.stringify(frames));
  assert.notEqual(frames.resumed.accent, frames.moving.accent);
});

test('one sound gates startup and animates with playback while the rest download', async (t) => {
  const page = await openDayTrack(t, controlTimelineEffects, () => {
    const activity = { id: 'walk', text: 'Walking', type: 'minutes', unit: 'min', goals: [] };
    const date = new Date();
    const older = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate() - 7)).toISOString().slice(0, 10);
    if (!localStorage.getItem('daytrack.timeline.v1')) {
      const values = { walk: { amount: 10, effort: .2, type: 'minutes', unit: 'min' } };
      localStorage.setItem('daytrack.timeline.v1', JSON.stringify({
        activities: [activity], days: { [older]: { values } },
      }));
    }

    const fetchAsset = window.fetch;
    const decoder = new OfflineAudioContext(1, 1, 44100);
    const holdDownloads = !sessionStorage.getItem('held-sound-downloads');
    sessionStorage.setItem('held-sound-downloads', 'true');
    window.clipRequests = [];
    window.clipReady = new Map();
    window.manifestRequests = 0;
    window.audioContexts = 0;
    window.audioTime = 1;
    window.playedSounds = [];
    window.fetch = async (path, options) => {
      if (path === '/submitsounds.json') {
        window.manifestRequests++;
        const response = await fetchAsset(path, options);
        const paths = await response.json();
        const first = 'submitsounds/2.mp3';
        return Response.json([first, ...paths.filter((sound) => sound !== first)]);
      }
      if (holdDownloads && path.startsWith('/submitsounds/')) {
        window.clipRequests.push(path);
        if (!window.releaseAllClips) await new Promise((resolve) => window.clipReady.set(path, resolve));
      }
      return fetchAsset(path, options);
    };
    window.AudioContext = class {
      state = 'suspended';
      destination = {};
      baseLatency = .5;

      constructor() { window.audioContexts++; }

      get currentTime() { return window.audioTime; }

      async resume() {
        await new Promise((resolve) => { window.finishAudioResume = resolve; });
        this.state = 'running';
      }

      async decodeAudioData(bytes) {
        const buffer = await decoder.decodeAudioData(bytes);
        window.decodedClips = (window.decodedClips ?? 0) + 1;
        return buffer;
      }

      createBufferSource() {
        let volume;
        return {
          connect(node) {
            volume = node;
            return node;
          },
          start(started, offset, duration) {
            window.playedSounds.push({ started, offset, duration, gain: volume.events });
          },
        };
      }

      createGain() {
        const events = [];
        return {
          events,
          connect() {},
          gain: {
            setValueAtTime: (value, time) => events.push(['level', value, time]),
            linearRampToValueAtTime: (value, time) => events.push(['fade', value, time]),
          },
        };
      }
    };
  });
  await page.setReducedMotion('no-preference');

  const result = await page.evaluate(async () => {
    const find = (selector) => document.querySelector(selector);
    const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const canvas = find('#graph');
    const context = canvas.getContext('2d');
    const logRow = () => find('#day-content .log-row');

    async function until(done, message) {
      for (let tries = 0; !done(); tries++) {
        if (tries === 90) throw new Error(message);
        await frame();
      }
    }

    function ringAlpha(day, radius) {
      const box = day.getBoundingClientRect();
      const x = Math.round(box.left + box.width / 2);
      const y = Math.round(box.top - canvas.getBoundingClientRect().top + 21 - radius);
      const pixels = context.getImageData(x - 1, y - 2, 3, 5).data;
      return Math.max(...pixels.filter((_, index) => index % 4 === 3));
    }

    async function save(day, amount) {
      day.click();
      Math.random = () => .95;
      find('.inline-editor input').value = amount;
      find('.inline-editor [type="submit"]').click();
      await until(() => logRow(), 'Save did not finish');
      return logRow().innerText.trim();
    }

    async function remove() {
      logRow().click();
      find('dialog .log-delete').click();
      await until(() => !logRow() && !find('dialog').open, 'Delete did not finish');
      await frame();
    }

    const clip = '/submitsounds/2.mp3';
    await until(() => window.clipReady.has(clip), 'The first clip was not requested on page load');
    await frame();
    const loading = find('#sound-loading');
    const todayButton = find('[aria-current="date"]');
    todayButton.focus();
    const initial = {
      visible: loading.checkVisibility(), requests: [...window.clipRequests],
      timelineInert: find('main').inert, toolbarInert: find('.toolbar').inert,
      dayFocused: document.activeElement === todayButton,
    };
    const startupAudioContexts = window.audioContexts;
    window.clipReady.get(clip)();
    await until(() => loading.hidden, 'The loading screen did not close');
    await until(() => window.clipRequests.length > 1, 'The remaining clips did not start in the background');
    todayButton.focus();
    const ready = {
      requests: window.clipRequests.length, dayFocused: document.activeElement === todayButton,
      toolbarInert: find('.toolbar').inert, warning: find('#sound-loading-warning').checkVisibility(),
    };

    const dates = [...document.querySelectorAll('.day')];
    const today = dates.indexOf(todayButton);
    const first = dates[today - 4];
    const second = dates[today - 1];
    const trailing = dates.slice(today - 6, today + 1);
    const positions = () => trailing.map((day) => day.getBoundingClientRect().top);
    const baseline = positions();
    const firstSave = await save(first, 20);
    await until(() => window.decodedClips === 1, 'First clip did not decode');
    const beforeResume = window.playedSounds.length;
    window.finishAudioResume();
    await until(() => window.playedSounds.length === 1, 'First clip did not play');
    window.audioTime = 1.4;
    window.advanceDayTrack(500);
    await frame();
    const beforeOutput = first.getBoundingClientRect().top;
    const ringRadius = 6 + 35 * (1 - .75 ** 4);
    const beforeRing = ringAlpha(first, ringRadius);
    window.audioTime = 2.5;
    await frame();
    const early = { top: first.getBoundingClientRect().top, ring: ringAlpha(first, ringRadius) };
    window.advanceDayTrack(4500);
    await frame();
    const heldTop = first.getBoundingClientRect().top;
    window.audioTime = 5.51;
    await frame();
    const firstSettled = first.getBoundingClientRect().top;

    const secondSave = await save(second, 30);
    await until(() => window.playedSounds.length === 2, 'Cached clip did not play again');
    window.audioTime += 1.5;
    await frame();
    const secondRing = ringAlpha(second, ringRadius);
    await remove();
    const afterDeleteRing = ringAlpha(second, ringRadius);
    first.click();
    await remove();
    window.advanceDayTrack(440);
    await frame();
    const requestsAfterSaves = window.clipRequests.length;
    window.releaseAllClips = true;
    for (const finish of window.clipReady.values()) finish();
    await until(() => window.clipRequests.length === 16, 'The background queue did not reach all the clips');
    return {
      initial, ready, baseline, startupAudioContexts, firstSave, beforeResume, beforeOutput, beforeRing,
      early, heldTop, firstSettled, secondSave, secondRing, afterDeleteRing,
      afterDelete: positions(), requests: window.clipRequests, manifestRequests: window.manifestRequests,
      requestsAfterSaves, played: window.playedSounds,
    };
  });

  assert.deepEqual(result.initial, {
    visible: true, requests: ['/submitsounds/2.mp3'],
    timelineInert: true, toolbarInert: true, dayFocused: false,
  });
  assert.deepEqual(result.ready, { requests: 4, dayFocused: true, toolbarInert: false, warning: false });
  assert.equal(result.requestsAfterSaves, result.ready.requests);
  assert.equal(result.firstSave, 'Walking\n20 min');
  assert.equal(result.secondSave, 'Walking\n30 min');
  assert.equal(result.startupAudioContexts, 0);
  assert.equal(result.beforeResume, 0);
  assert.equal(result.beforeOutput, result.baseline[2]);
  assert.ok(result.firstSettled < result.early.top && result.early.top < result.beforeOutput);
  assert.ok(result.early.ring > result.beforeRing + 50, JSON.stringify(result.early));
  assert.equal(result.early.top, result.heldTop);
  assert.equal(result.manifestRequests, 1);
  assert.deepEqual([...result.requests].sort(), Array.from({ length: 16 }, (_, index) => `/submitsounds/${index + 1}.mp3`).sort());
  assert.deepEqual(result.played, [1, 5.51].map((started) => ({
    started, offset: .10, duration: 4,
    gain: [['level', .25, started], ['level', .25, started + 4 - .75], ['fade', 0, started + 4]],
  })));
  assert.ok(result.secondRing > 50, JSON.stringify(result.secondRing));
  assert.equal(result.afterDeleteRing, 0);
  assert.deepEqual(result.afterDelete, result.baseline);
  assert.ok(result.baseline.every((top) => top === result.baseline[0]));

  await page.reload();
  await settle(page);
  const reloaded = await page.evaluate(() => {
    const dates = [...document.querySelectorAll('.day')];
    const today = dates.indexOf(document.querySelector('[aria-current="date"]'));
    const logs = [];
    for (const offset of [-7, -4, -1]) {
      dates[today + offset].click();
      logs.push(document.querySelector('.log-row')?.innerText.trim() ?? null);
    }
    return {
      logs,
      trailing: dates.slice(today - 6, today + 1).map((day) => day.getBoundingClientRect().top),
    };
  });
  assert.deepEqual(reloaded.logs, ['Walking\n10 min', null, null]);
  assert.deepEqual(reloaded.trailing, result.afterDelete);
});

test('a stalled starter clip releases the loading screen and logs can save while audio recovers', async (t) => {
  const page = await openDayTrack(t, () => {
    localStorage.setItem('daytrack.timeline.v1', JSON.stringify({
      activities: [{ id: 'walk', text: 'Walking', type: 'minutes', unit: 'min', goals: [] }],
      days: {},
    }));
    const fetchAsset = window.fetch;
    window.fetch = async (path, options) => {
      if (path === '/submitsounds.json') return Response.json(['submitsounds/1.mp3', 'submitsounds/2.mp3']);
      if (path === '/submitsounds/1.mp3') {
        await new Promise((resolve) => { window.failStarter = resolve; });
        return new Response(null, { status: 503 });
      }
      if (path === '/submitsounds/2.mp3') {
        await new Promise((resolve) => { window.finishBackground = resolve; });
      }
      return fetchAsset(path, options);
    };
  });
  await page.setViewport(390, 844);
  await settle(page);
  const state = await page.evaluate(async () => {
    const find = (selector) => document.querySelector(selector);
    const today = find('[aria-current="date"]');
    const warning = find('#sound-loading-warning');
    async function until(done, message) {
      for (let tries = 0; !done(); tries++) {
        if (tries === 60) throw new Error(message);
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    }

    today.click();
    const whileLoading = {
      loading: find('#sound-loading').checkVisibility(),
      drawer: find('#day-drawer').checkVisibility(),
      warning: warning.innerText,
    };
    find('.inline-editor input').value = 20;
    find('.inline-editor [type="submit"]').click();
    await until(() => today.hasAttribute('data-work'), 'The saved dot waited for a download');
    const row = find('.log-row').innerText.trim();
    window.failStarter();
    window.finishBackground();
    await until(() => warning.hidden, 'A ready clip did not clear the loading message');
    return { whileLoading, row };
  });
  assert.deepEqual(state, {
    whileLoading: { loading: false, drawer: true, warning: 'Save sounds are loading in the background.' },
    row: 'Walking\n20 min',
  });
});
test('swiping reveals the glow continuing at the same speed beyond either end of its route', async (t) => {
  const page = await openDayTrack(t, controlTimelineEffects);

  for (const direction of [1, -1]) {
    await settle(page);
    const y = await page.evaluate(() => {
      const graph = document.querySelector('#graph');
      const context = graph.getContext('2d');
      const { width, height } = graph;
      const today = Date.parse(document.querySelector('[aria-current="date"]').dataset.date);
      window.glowDay = () => {
        const { data } = context.getImageData(0, Math.floor(height * .56), width, 1);
        const day = document.querySelector('.day');
        const origin = (Date.parse(day.dataset.date) - today) / 86_400_000;
        const x = parseFloat(day.style.translate);
        for (let pixel = 0; pixel < width; pixel++) {
          const i = pixel * 4;
          if (data[i] > 235 && data[i + 1] > 235 && data[i + 2] > 235 && data[i + 3] > 220) {
            return origin + (pixel - x) / (width / 21);
          }
        }
        return null;
      };
      window.stepGlow = async (duration) => {
        for (let remaining = duration; remaining > 0; remaining -= 40) {
          window.advanceDayTrack(Math.min(40, remaining));
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
      };
      return Math.round(graph.getBoundingClientRect().top + height * .42);
    });
    await page.evaluate(direction > 0 ? () => window.traverse(0) : () => window.traverse(1));
    await page.evaluate(() => { window.advanceDayTrack(2500); });
    await settle(page);
    const swipe = () => page.swipe(direction > 0 ? 1290 : 125, direction > 0 ? 125 : 1290, y);
    await swipe();

    const days = await page.evaluate(async () => {
      await window.stepGlow(800);
      const positions = [window.glowDay()];
      await window.stepGlow(180);
      positions.push(window.glowDay());
      window.traverse(2);
      await window.stepGlow(180);
      positions.push(window.glowDay());
      return positions;
    });
    assert.ok(days.every((day) => day !== null), JSON.stringify({ direction, days }));
    const [end, first, second] = days.map((day) => day * direction);
    assert.ok(Math.abs(end - 19.5) < .1, JSON.stringify({ direction, days }));
    assert.ok(first > end + 2 && Math.abs((second - first) - (first - end)) < .08, JSON.stringify({ direction, days }));

    const centeredDate = () => document.querySelector('.day[tabindex="0"]').dataset.date;
    const beforeChase = await page.evaluate(centeredDate);
    await swipe();
    const afterChase = await page.evaluate(async () => {
      await window.stepGlow(600);
      return { glow: window.glowDay(), center: document.querySelector('.day[tabindex="0"]').dataset.date };
    });
    assert.equal(afterChase.glow, null);
    assert.ok(direction * (Date.parse(afterChase.center) - Date.parse(beforeChase)) > 10 * 86_400_000);
    if (direction > 0) await page.reload();
  }
});

test('traveling glows cross the same fraction of the timeline on phones and desktops', async (t) => {
  const page = await openDayTrack(t, controlTimelineEffects);
  await page.setReducedMotion('no-preference');

  for (const width of [360, 1440, 2560]) {
    await page.setViewport(width, width === 360 ? 780 : 900);
    await page.reload();
    await settle(page);
    const positions = await page.evaluate(async () => {
      const graph = document.querySelector('#graph');
      const context = graph.getContext('2d');
      function glowPosition() {
        const { width, height } = graph;
        const { data } = context.getImageData(0, Math.floor(height * .56), width, 1);
        for (let x = 0; x < width; x++) {
          if (Math.abs(x - width / 2) < 8) continue; // Today's dot has its own white center.
          const i = x * 4;
          if (data[i] > 235 && data[i + 1] > 235 && data[i + 2] > 235 && data[i + 3] > 220) return x / width;
        }
        return null;
      }

      window.traverse(0);
      const positions = [];
      for (const elapsed of [1100, 900]) {
        window.advanceDayTrack(elapsed);
        await new Promise((resolve) => requestAnimationFrame(resolve));
        positions.push(glowPosition());
      }
      return positions;
    });
    for (const [index, expected] of [.19, .70].entries()) {
      assert.ok(positions[index] !== null && Math.abs(positions[index] - expected) < .015,
        JSON.stringify({ width, positions }));
    }
  }
});

test('an off-center Split Pulse keeps its outgoing glows moving outward on a phone', async (t) => {
  const page = await openDayTrack(t, controlTimelineEffects);
  await page.setViewport(360, 780);
  await page.setReducedMotion('reduce');
  await settle(page);
  await page.evaluate(() => {
    const timeline = document.querySelector('#timeline');
    for (let i = 0; i < 3; i++) {
      timeline.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    }
  });
  await settle(page);
  await page.setReducedMotion('no-preference');
  await settle(page);

  const { todayX, arriving, returning } = await page.evaluate(async () => {
    const graph = document.querySelector('#graph');
    const context = graph.getContext('2d');
    const todayX = parseFloat(document.querySelector('[aria-current="date"]').style.translate);
    async function rightGlowAfter(elapsed) {
      window.advanceDayTrack(elapsed);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const { width, height } = graph;
      const { data } = context.getImageData(0, Math.floor(height * .56), width, 1);
      for (let x = width / 2; x < width; x++) {
        if (Math.abs(x - todayX) < 8) continue;
        const i = x * 4;
        if (data[i] > 235 && data[i + 1] > 235 && data[i + 2] > 235 && data[i + 3] > 220) return x;
      }
      return null;
    }
    window.traverse(5);
    return { todayX, arriving: await rightGlowAfter(2200), returning: await rightGlowAfter(2600) };
  });
  assert.equal(todayX, 333);
  assert.ok(arriving !== null && arriving < todayX);
  assert.equal(returning, null, `An outgoing glow returned at x=${returning}`);
});

test('traveling effects and silent ripples cover the same screen distance on flat and steep paths', async (t) => {
  const page = await openDayTrack(t);
  const result = await page.evaluate(async () => {
    const { createRipple, paintGraph } = await import('/graph.js');
    const canvas = document.createElement('canvas');
    const drawerGlow = document.createElement('canvas');
    const width = 1440;
    const height = 600;
    canvas.width = drawerGlow.width = width;
    canvas.height = drawerGlow.height = height;
    drawerGlow.style.cssText = `position:fixed; inset:0; width:${width}px; height:${height}px;`;
    document.body.append(drawerGlow);

    function captureTips(target) {
      const context = target.getContext('2d');
      const arc = context.arc.bind(context);
      const fill = context.fill.bind(context);
      const tips = [];
      let center;
      context.arc = (x, y, radius, ...args) => {
        center = { x, y, radius };
        arc(x, y, radius, ...args);
      };
      context.fill = (...args) => {
        const color = context.fillStyle;
        const white = typeof color === 'string' && (color.startsWith('#ffffff') || color.startsWith('rgba(255, 255, 255,'));
        if (center && (white || color instanceof CanvasGradient)) {
          tips.push(center);
        }
        fill(...args);
      };
      return tips;
    }

    const tips = captureTips(canvas);
    const drawerTips = captureTips(drawerGlow);
    const spacing = 61;
    const baseline = height * .56;
    const pointAt = (index) => ({
      index, x: width / 2 + index * spacing, y: index === 0 ? baseline - 175 : baseline,
      count: 0, power: 0,
    });
    const frame = {
      width, height, spacing, baseline, ratio: 1, today: 100, drawerGlow, pointAt,
      points: Array.from({ length: 23 }, (_, index) => pointAt(index - 11)),
      colors: { accent: '#9bfae2', secondary: '#aaa1ff', spark: '#efbaf4' },
    };
    const splitPointAt = (index) => index === 1 ? { ...pointAt(index), y: baseline + 155 } : pointAt(index);
    const splitFrame = { ...frame, pointAt: splitPointAt, points: frame.points.map(({ index }) => splitPointAt(index)) };
    const kinds = [
      'daybreak-sweep', 'backlight-sweep', 'crossing-lights', 'over-under', 'sky-ribbon',
      'split-pulse', 'skipping-sparks', 'twin-ribbons', 'beacon-landing', 'drawer-loop', 'silent-ripple',
    ];
    const results = {};
    for (const kind of kinds) {
      const looping = kind === 'drawer-loop';
      const silent = kind === 'silent-ripple';
      const graph = kind === 'split-pulse' ? splitFrame : frame;
      const wave = {
        kind: looping ? 'daybreak-sweep' : kind, started: 0, panel: looping,
        from: -11, to: 11, anchor: 0, direction: 1, side: -1, entry: { day: -8, y: -1 },
      };
      const visit = looping
        ? { panel: { left: 550, right: 890, top: 320, bottom: 550 }, stage: { left: 0, top: 0 } }
        : null;
      const ripple = silent && createRipple(0, 0, { spacing, width });
      const latest = silent ? 270 : 4500;
      const stats = { samples: 0, farthestError: 0, holds: 0, steep: 0 };
      function draw(now) {
        tips.length = drawerTips.length = 0;
        if (ripple) ripple.progress = ripple.progressAt(now);
        paintGraph(canvas, { ...graph, now, visit, wave: silent ? undefined : wave, ripples: silent ? [ripple] : [] });
        return [...(looping ? drawerTips : tips)];
      }
      if (kind === 'split-pulse') {
        draw(0);
        const { arrival, ripple } = wave.motion;
        const shorterEnd = (arrival.length + ripple.tracks[0].length) / .81;
        const longerEnd = (arrival.length + ripple.distance) / .81;
        stats.oneSideFaded = draw(shorterEnd + 1).map(({ x }) => x);
        stats.bothSidesFaded = draw(longerEnd).length;
        stats.reappearing = draw(longerEnd + 120).map(({ x, y }) => [x, y]);
        stats.endNodes = [-4, 4].map((day) => [pointAt(day).x, pointAt(day).y]);
      }
      for (let now = 11; now < latest; now += silent ? 14 : 67) {
        const before = draw(now);
        const after = draw(now + 4);
        if (before.length !== after.length) continue;
        if (kind === 'beacon-landing') {
          const { arrival, descent } = wave.motion;
          const hovering = arrival.length / .81;
          const dropping = hovering + 700;
          const landing = dropping + descent.length / .81;
          const easing = [[hovering - 130, hovering], [dropping, dropping + 130], [landing - 130, landing + 130]];
          if (easing.some(([start, end]) => now < end && now + 4 > start)) continue;
        }
        for (const [index, start] of before.entries()) {
          const end = after[index];
          const distance = Math.hypot(end.x - start.x, end.y - start.y);
          if (distance < .01 && (kind === 'split-pulse' || kind === 'beacon-landing')) {
            stats.holds++;
            continue;
          }
          stats.samples++;
          if (Math.abs(end.y - start.y) > 2.5) stats.steep++;
          stats.farthestError = Math.max(stats.farthestError, Math.abs(distance - .81 * 4));
        }
      }
      results[kind] = stats;
    }
    return results;
  });
  for (const [kind, stats] of Object.entries(result)) {
    assert.ok(stats.samples >= 10 && stats.farthestError < .45, JSON.stringify({ kind, stats }));
  }
  assert.ok(result['daybreak-sweep'].steep >= 2);
  const split = result['split-pulse'];
  assert.equal(split.oneSideFaded.length, 1);
  assert.ok(split.oneSideFaded[0] > split.endNodes[0][0] && split.oneSideFaded[0] < split.endNodes[1][0]);
  assert.equal(split.bothSidesFaded, 0);
  assert.deepEqual(split.reappearing, split.endNodes);
  assert.ok(split.holds > 0 && result['beacon-landing'].holds > 0);
});

test('traveling lights charge nodes on contact and fade after passing', async (t) => {
  const page = await openDayTrack(t);
  const result = await page.evaluate(async () => {
    const { paintGraph } = await import('/graph.js');
    const canvas = document.createElement('canvas');
    const width = canvas.width = 960;
    const height = canvas.height = 540;
    const speed = .81 * width / 1440;
    const spacing = 60;
    const baseline = height * .56;
    const pointAt = (index) => ({ index, x: width / 2 + index * spacing, y: baseline, count: 0, power: 0 });
    const frame = {
      width, height, spacing, baseline, ratio: 1, today: 100, drawerGlow: {}, pointAt,
      points: Array.from({ length: 17 }, (_, index) => pointAt(index - 8)),
      colors: { accent: '#9bfae2', secondary: '#aaa1ff', spark: '#efbaf4' },
    };
    const context = canvas.getContext('2d');
    const createGradient = context.createRadialGradient.bind(context);
    const charges = new Map();
    context.createRadialGradient = (x, y, inner, endX, endY, radius) => {
      const gradient = createGradient(x, y, inner, endX, endY, radius);
      // Capture the opacity actually painted at the center of each node halo.
      if (radius === 24) {
        const add = gradient.addColorStop.bind(gradient);
        gradient.addColorStop = (position, color) => {
          if (position === 0) charges.set(x, parseInt(color.slice(-2), 16));
          add(position, color);
        };
      }
      return gradient;
    };
    const makeWave = (kind, options) => ({
      kind, started: 0, from: -12, to: 12, anchor: 0, direction: 1, side: -1, ...options,
    });
    function draw(wave, now, day = 0) {
      charges.clear();
      paintGraph(canvas, { ...frame, wave, now });
      return charges.get(pointAt(day).x) ?? 0;
    }
    const approach = 12 * spacing / speed;
    const sweep = makeWave('daybreak-sweep');
    const inkedReverse = makeWave('backlight-sweep', { ink: 'spark' });
    const weave = makeWave('over-under');
    draw(weave, 0);
    const weaveContact = weave.motion.length / 2 / speed;
    const beacon = makeWave('beacon-landing', { entry: { day: -12, y: -1 } });
    draw(beacon, 0);
    const hover = beacon.motion.arrival.length / speed;
    const landing = hover + 700 + beacon.motion.descent.length / speed;
    const nextNode = landing + beacon.motion.exit.distanceAtDay(1) / speed;
    return {
      forwards: [-35, -1, 0, 250, 600, 1100].map((offset) => draw(sweep, approach + offset)),
      backwards: [-1, 0, 600].map((offset) => draw(inkedReverse, approach + offset)),
      weave: [draw(weave, weaveContact, 0), draw(weave, weaveContact + 180, 1)],
      beacon: [draw(beacon, hover + 350), draw(beacon, landing - 1), draw(beacon, landing), draw(beacon, landing + 600)],
      beaconNext: [-1, 0, 600].map((offset) => draw(beacon, nextNode + offset, 1)),
    };
  });
  const [approaching, before, peak, fading, faint, settled] = result.forwards;
  assert.deepEqual([approaching, before, settled], [0, 0, 0]);
  assert.equal(peak, Math.round(.3 * 255));
  assert.ok(peak > fading && fading > faint && faint > settled, JSON.stringify(result));
  assert.deepEqual(result.backwards, [0, peak, faint]);
  assert.deepEqual(result.weave, [peak, 0]);
  assert.deepEqual(result.beacon, [0, 0, peak, faint]);
  assert.deepEqual(result.beaconNext, [0, peak, faint]);
});

test('random effects can follow, leave, pulse, and recolor the graph, or land on the busiest day', async (t) => {
  const page = await openDayTrack(t, controlTimelineEffects);
  await page.setReducedMotion('no-preference');
  await settle(page);
  const colorSteps = await page.evaluate(async () => {
    const accent = () => document.documentElement.style.getPropertyValue('--accent');
    const result = [accent()];
    for (const step of [120, 3000, 3000]) {
      window.advanceDayTrack(step);
      await new Promise((resolve) => setTimeout(() => requestAnimationFrame(resolve), 100));
      result.push(accent());
    }
    return result.map((color) => parseInt(color.slice(3, 5), 16));
  });
  assert.ok(Math.abs(colorSteps[1] - colorSteps[0]) <= 3);
  assert.ok(colorSteps[1] > colorSteps[2] && colorSteps[2] > colorSteps[3], JSON.stringify(colorSteps));

  const alpha = await page.evaluate(async () => {
    const canvas = document.querySelector('#graph');
    const context = canvas.getContext('2d');
    const width = canvas.clientWidth;
    const spacing = width / 21;
    const reach = 21 / 2 + 9;
    const progress = .335;
    const offset = reach * (1 - 2 * progress);
    const positions = [width / 2 - offset * spacing, width / 2 + offset * spacing];
    const sample = () => positions.map((x) => context.getImageData(Math.round(x), Math.floor(canvas.clientHeight * .56), 1, 1).data[3]);
    const results = [sample()];
    for (let index = 0; index < 3; index++) {
      window.traverse(index);
      window.advanceDayTrack(3300 * progress);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      results.push(sample());
      await window.finishGlow();
    }
    return results;
  });
  assert.ok(alpha[1][0] > alpha[0][0] + 40);
  assert.ok(Math.abs(alpha[1][1] - alpha[0][1]) <= 2);
  assert.ok(Math.abs(alpha[2][0] - alpha[0][0]) <= 2);
  assert.ok(alpha[2][1] > alpha[0][1] + 40);
  assert.ok(alpha[3][0] > alpha[0][0] + 40);
  assert.ok(alpha[3][1] > alpha[0][1] + 40);

  const playful = await page.evaluate(async () => {
    const canvas = document.querySelector('#graph');
    const context = canvas.getContext('2d');
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const height = canvas.clientHeight;
    const spacing = canvas.clientWidth / 21;
    const baseline = height * .56;
    const reach = 19.5;
    const time = (yAt, from, to) => window.glowTravelTime((day) => [day * spacing, yAt(day)], from, to);
    const weave = (amplitude, period) => (day) => baseline + height * amplitude * Math.sin(day * Math.PI / period);
    const sample = (offset, y) => {
      const x = Math.round(canvas.clientWidth / 2 + offset * spacing);
      const data = context.getImageData(x - 2, Math.round(y) - 2, 5, 5).data;
      return Math.max(...data.filter((_, index) => index % 4 === 3));
    };
    async function play(kind, elapsed, points, rolls) {
      window.traverse(kind, rolls);
      window.advanceDayTrack(elapsed);
      await frame();
      const visible = points.map(([offset, y]) => sample(offset, y));
      await window.finishGlow();
      return visible;
    }
    const fall = .62;
    const launchDay = 4;
    const exit = .45;
    const pulseRing = [[0, baseline - 25]];
    const pulseEnds = [-4, 4].map((offset) => [offset, baseline - 9]);
    const fallDay = (position) => launchDay + .6 * Math.sin(Math.PI * position);
    const fallY = (position) => height * (-.14 + .7 * position ** 1.24);
    const fallTime = (end) => window.glowTravelTime((position) => [fallDay(position) * spacing, fallY(position)], 0, end);
    const launchExit = launchDay + (-reach - launchDay) * exit;
    const exitY = (day) => baseline + height * .18 * Math.sin(Math.PI * Math.min(1, (day - launchDay) / (-reach - launchDay) * 2.6));
    const pulseTime = (offset) => (reach + offset) * spacing / .81;
    const splitExit = 6;
    const hopY = (day) => {
      const step = Math.floor(day / 3);
      return baseline + height * (step % 2 ? .27 : -.27) * Math.sin(Math.PI * (day / 3 - step));
    };
    await frame();
    return {
      pulseRingBase: sample(...pulseRing[0]),
      pulseBase: pulseEnds.map(([offset, y]) => sample(offset, y)),
      below: await play(3, time(weave(-.31, 5), -reach, -2.5), [[-2.5, baseline + height * .31]]),
      above: await play(3, time(weave(-.31, 5), -reach, 2.5), [[2.5, baseline - height * .31]]),
      launch: await play(4, fallTime(fall), [[fallDay(fall), fallY(fall)]], [.99, .69]),
      launchExit: await play(4, fallTime(1) + time(exitY, launchDay, launchExit), [[launchExit, baseline]], [.99, .69]),
      pulseRing: (await play(5, pulseTime(0) + 24, pulseRing))[0],
      pulseFaded: await play(5, pulseTime(4), pulseEnds),
      pulseFadingIn: await play(5, pulseTime(4) + 85, pulseEnds),
      pulseFadedIn: await play(5, pulseTime(4) + 230, pulseEnds),
      splitExit: await play(5, pulseTime(splitExit) + 240, [[-splitExit, baseline], [splitExit, baseline]]),
      hop: await play(6, time(hopY, -reach, -1.5), [[-1.5, baseline + height * .27]]),
      braid: [
        ...(await play(7, time(weave(-.21, 6), -reach, -3), [[-3, baseline + height * .21]])),
        ...(await play(7, time(weave(.29, 6), -reach, -3), [[-3, baseline - height * .29]])),
      ],
    };
  });
  for (const effect of ['below', 'above', 'launch', 'launchExit', 'splitExit', 'hop', 'braid']) {
    assert.ok(playful[effect].every((opacity) => opacity > 140), JSON.stringify({ effect, playful }));
  }
  assert.ok(playful.pulseRing > playful.pulseRingBase + 70, JSON.stringify(playful));
  for (const [index, opacity] of playful.pulseFaded.entries()) {
    assert.ok(opacity < playful.pulseBase[index] + 25, JSON.stringify(playful));
    assert.ok(playful.pulseFadingIn[index] > opacity + 4, JSON.stringify(playful));
    assert.ok(playful.pulseFadedIn[index] > playful.pulseFadingIn[index] + 12, JSON.stringify(playful));
  }

  const wake = await page.evaluate(async () => {
    const canvas = document.querySelector('#graph');
    const context = canvas.getContext('2d');
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const sample = (offset) => {
      const x = Math.round(canvas.clientWidth * (.5 + offset / 21));
      return Array.from(context.getImageData(x, Math.floor(canvas.clientHeight * .56), 1, 1).data);
    };
    const duration = 3300 * .6;
    async function play(chance) {
      window.traverse(0, [chance, .95]);
      window.advanceDayTrack(duration);
      await frame();
      const pixels = [-2, -2.35, 8].map(sample);
      const spark = document.documentElement.style.getPropertyValue('--spark');
      await window.finishGlow();
      return { pixels, spark: [1, 3, 5].map((from) => parseInt(spark.slice(from, from + 2), 16)) };
    }
    const plain = await play(.3);
    const colored = await play(.29);
    return { plain, colored };
  });
  const colorDistance = ({ pixels, spark }, pixel) =>
    spark.reduce((total, channel, index) => total + Math.abs(pixels[pixel][index] - channel), 0);
  for (const index of [0, 1]) {
    assert.ok(colorDistance(wake.colored, index) < colorDistance(wake.plain, index), JSON.stringify(wake));
    assert.ok(wake.colored.pixels[index][3] > wake.plain.pixels[index][3] + 12, JSON.stringify(wake));
  }
  assert.equal(wake.colored.pixels[2][3], wake.plain.pixels[2][3]);

  const visits = await page.evaluate(async () => {
    const drawer = document.querySelector('#day-drawer');
    const glow = document.querySelector('#drawer-glow');
    const overlay = glow.getContext('2d');
    const graph = document.querySelector('#graph');
    const graphContext = graph.getContext('2d');
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    document.querySelector('[aria-current="date"]').click();
    await new Promise((resolve) => setTimeout(resolve, 260));
    const box = drawer.getBoundingClientRect();
    const center = (box.left + box.right) / 2;
    const sides = [box.left - 5, box.right + 5];
    const middle = (box.top + box.bottom) / 2;
    const alpha = (context, x, y) => {
      const rgba = context.getImageData(Math.round(x) - 2, Math.round(y) - 2, 5, 5).data;
      return Math.max(...rgba.filter((_, index) => index % 4 === 3));
    };

    async function trace(kind, chance) {
      await window.finishGlow();
      window.traverse(kind, [.99, chance]);
      let completed = false;
      let appeared = false;
      let continued = false;
      let enteredFrom = null;
      for (let time = 60; time <= 4900; time += 60) {
        window.advanceDayTrack(60);
        await frame();
        if (glow.hidden) {
          if (appeared) {
            const direction = kind === 0 ? 1 : -1;
            const y = graph.clientHeight * .56;
            for (let offset = 3; offset <= 9; offset += .25) {
              const x = graph.clientWidth * (.5 + direction * offset / 21);
              continued ||= alpha(graphContext, x, y) > 231;
            }
          }
          continue;
        }
        appeared = true;
        const arrival = sides.map((x) => alpha(overlay, x, box.top + 14));
        if (enteredFrom === null && Math.max(...arrival) > 48) enteredFrom = arrival[0] > arrival[1] ? 'left' : 'right';
        const edges = [[sides[0], middle], [sides[1], middle], [center, box.top - 5], [center, box.bottom + 5]];
        completed ||= edges.every(([x, y]) => alpha(overlay, x, y) > 74);
      }
      return { appeared, completed, continued, enteredFrom };
    }
    return {
      rejected: await trace(0, .4),
      forward: await trace(0, .399),
      reverse: await trace(1, .399),
    };
  });
  assert.equal(visits.rejected.appeared, false);
  assert.deepEqual(visits.forward, { appeared: true, completed: true, continued: true, enteredFrom: 'left' });
  assert.deepEqual(visits.reverse, { appeared: true, completed: true, continued: true, enteredFrom: 'right' });

  const handoffs = await page.evaluate(async () => {
    const graph = document.querySelector('#graph');
    const glow = document.querySelector('#drawer-glow');
    const drawer = document.querySelector('#day-drawer').getBoundingClientRect();
    const graphContext = graph.getContext('2d');
    const glowContext = glow.getContext('2d');
    let tipPainted = false;
    const fill = glowContext.fill.bind(glowContext);
    glowContext.fill = (...args) => {
      tipPainted = true;
      fill(...args);
    };
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const baseline = Math.floor(graph.clientHeight * .56);
    const spacing = graph.clientWidth / 21;
    const x = 100;
    const width = Math.floor(drawer.left) - x - 55;

    function graphTrail(ribbon) {
      const { data } = graphContext.getImageData(x, 0, width, graph.height);
      let total = 0;
      for (let y = 0; y < graph.height; y += 3) {
        if (ribbon ? Math.abs(y - baseline) <= 26 : Math.abs(y - baseline) > 5) continue;
        for (let column = 0; column < width; column += 3) {
          const day = (x + column - graph.clientWidth / 2) / spacing;
          // Measure the traveling trail between nodes, where their afterglow cannot reach.
          if (!ribbon && Math.abs(day - Math.round(day)) * spacing <= 25) continue;
          total += data[(y * width + column) * 4 + 3];
        }
      }
      return total;
    }

    function loopTrail() {
      if (glow.hidden) return 0;
      const { data } = glowContext.getImageData(0, 0, glow.width, glow.height);
      let total = 0;
      for (let y = 0; y < glow.height; y += 4) {
        for (let x = 0; x < glow.width; x += 4) total += data[(y * glow.width + x) * 4 + 3];
      }
      return total;
    }

    async function step(time) {
      tipPainted = false;
      window.advanceDayTrack(time);
      await frame();
    }

    async function handoff(kind, rolls) {
      await window.finishGlow();
      const ribbon = kind === 3;
      const idle = graphTrail(ribbon);
      window.traverse(kind, rolls);
      let before = idle;
      for (let turn = 0; turn < 120 && glow.hidden; turn++) {
        await step(20);
        if (glow.hidden) before = Math.max(before, graphTrail(ribbon));
      }
      if (glow.hidden) throw new Error('Drawer Loop did not begin');
      const during = graphTrail(ribbon);
      for (let turn = 0; turn < 120 && tipPainted; turn++) await step(25);
      if (tipPainted || glow.hidden) throw new Error('Drawer Loop did not return to the graph');
      const after = graphTrail(ribbon);
      const returningTail = loopTrail();
      await step(115);
      const fadingTail = loopTrail();
      await step(550);
      return { idle, before, during, after, returningTail, fadingTail, loopCleared: glow.hidden };
    }
    return [await handoff(0, [.29, .8, .399]), await handoff(3, [.99, .399])];
  });
  for (const effect of handoffs) {
    assert.ok(effect.before > effect.idle + 100, JSON.stringify(effect));
    assert.equal(effect.during, effect.idle);
    assert.ok(Math.abs(effect.after - effect.idle) < 10, JSON.stringify(effect));
    assert.ok(effect.returningTail > effect.fadingTail && effect.fadingTail > 0, JSON.stringify(effect));
    assert.equal(effect.loopCleared, true);
  }

  const companions = await page.evaluate(async () => {
    const graph = document.querySelector('#graph');
    const glow = document.querySelector('#drawer-glow');
    const context = graph.getContext('2d');
    const { clientWidth: width, clientHeight: height } = graph;
    const baseline = height * .56;
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const samples = [.60, .65];

    async function trace(kind, offsetFor, yFor) {
      const tipOpacity = (progress) => {
        const offset = offsetFor(progress);
        const x = width * (.5 + offset / 21);
        const y = yFor(offset);
        const { data } = context.getImageData(Math.round(x) - 2, Math.round(y) - 2, 5, 5);
        return Math.max(...data.filter((_, index) => index % 4 === 3));
      };
      await window.finishGlow();
      const idle = samples.map(tipOpacity);
      window.traverse(kind, [.99, .399]);
      let previous = 0;
      const moving = [];
      for (const progress of samples) {
        const time = window.glowTravelTime((position) => {
          const day = offsetFor(position);
          return [day * width / 21, yFor(day)];
        }, 0, progress);
        window.advanceDayTrack(time - previous);
        await frame();
        moving.push({ looping: !glow.hidden, opacity: tipOpacity(progress) });
        previous = time;
      }
      return { idle, moving };
    }

    const offset = (progress) => 39 * (progress - .5);
    return {
      crossing: await trace(2, (progress) => -offset(progress), () => baseline),
      ribbons: await trace(7, offset, (day) => baseline + height * .29 * Math.sin(day * Math.PI / 6)),
    };
  });
  for (const [name, { idle, moving }] of Object.entries(companions)) {
    for (const [index, { looping, opacity }] of moving.entries()) {
      assert.ok(looping && opacity > idle[index] + 35, JSON.stringify({ name, idle, moving }));
    }
  }

  const eligible = await page.evaluate(async () => {
    const glow = document.querySelector('#drawer-glow');
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const visited = [];
    for (let kind = 2; kind < 9; kind++) {
      await window.finishGlow();
      const rolls = kind === 4 || kind === 8 ? [.99, .5, .399] : [.99, .399];
      window.traverse(kind, rolls);
      let seen = false;
      for (let time = 0; time < 4800 && !seen; time += 200) {
        window.advanceDayTrack(200);
        await frame();
        seen = !glow.hidden;
      }
      visited.push(seen);
    }
    document.querySelector('#close-day').click();
    window.advanceDayTrack(100);
    await frame();
    return { visited, hiddenAfterClose: glow.hidden };
  });
  assert.ok(eligible.visited.every(Boolean), JSON.stringify(eligible));
  assert.equal(eligible.hiddenAfterClose, true);

  await page.evaluate(() => {
    const today = document.querySelector('[aria-current="date"]').dataset.date;
    const toDateKey = (offset) => new Date(Date.parse(today) + offset * 86_400_000).toISOString().slice(0, 10);
    const activities = Array.from({ length: 5 }, (_, index) => ({
      id: String(index), text: 'Activity ' + index, type: 'minutes', unit: 'min', goals: [],
    }));
    const value = { amount: 30, effort: .2896 };
    const days = {};
    for (let offset = -8; offset <= 0; offset++) {
      const active = offset === -1 ? activities : activities.slice(0, 1);
      days[toDateKey(offset)] = { values: Object.fromEntries(active.map(({ id }) => [id, value])) };
    }
    localStorage.setItem('daytrack.timeline.v1', JSON.stringify({ activities, days }));
  });
  await page.reload();
  await settle(page);
  const still = await page.evaluate(() => {
    const canvas = document.querySelector('#graph');
    const context = canvas.getContext('2d');
    const stage = canvas.getBoundingClientRect();
    const activeDays = [...document.querySelectorAll('.day[data-work]')];
    const sampleAbove = (day) => {
      const box = day.getBoundingClientRect();
      return context.getImageData(Math.round(box.left + box.width / 2), Math.round(box.top - stage.top + 13), 1, 1).data[3];
    };
    return [sampleAbove(activeDays.at(-3)), sampleAbove(activeDays.at(-2))];
  });
  assert.ok(still[1] > still[0] + 15);

  const editorVisited = await page.evaluate(async () => {
    const find = (selector) => document.querySelector(selector);
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    find('[aria-current="date"]').click();
    find('.log-row').click();
    await new Promise((resolve) => setTimeout(resolve, 220));
    const box = find('dialog[open]').getBoundingClientRect();
    const glow = find('#drawer-glow');
    const context = glow.getContext('2d');
    const x = Math.round((box.left + box.right) / 2);
    const y = Math.round(box.bottom + 5);
    window.traverse(1, [.99, .399]);
    let bottomLit = false;
    for (let time = 0; time < 4500 && !bottomLit; time += 100) {
      window.advanceDayTrack(100);
      await frame();
      if (glow.hidden) continue;
      const pixels = context.getImageData(x - 2, y - 2, 5, 5).data;
      bottomLit = pixels.some((alpha, index) => index % 4 === 3 && alpha > 65);
    }
    find('#close-dialog').click();
    find('#close-day').click();
    return bottomLit;
  });
  assert.equal(editorVisited, true);

  const landing = await page.evaluate(async () => {
    const canvas = document.querySelector('#graph');
    const context = canvas.getContext('2d');
    const stage = canvas.getBoundingClientRect();
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const best = document.querySelector('[aria-current="date"]').previousElementSibling.getBoundingClientRect();
    const x = best.left + best.width / 2;
    const nodeY = best.top - stage.top + 21;
    const height = canvas.clientHeight;
    const size = Math.min(32, height * .048);
    const roomAbove = Math.min(height * .27, nodeY - height * .07);
    const hover = nodeY + (roomAbove < height * .19 ? height * .27 : -roomAbove);
    const sample = (x, y) => {
      const data = context.getImageData(Math.round(x) - 2, Math.round(y) - 2, 5, 5).data;
      return Math.max(...data.filter((_, index) => index % 4 === 3));
    };
    let elapsed = 0;
    async function go(to) {
      window.advanceDayTrack(to - elapsed);
      elapsed = to;
      await frame();
    }
    await window.finishGlow();
    window.traverse(8, [.99, .65]);
    const entryX = canvas.clientWidth * (.5 + 19.5 / 21);
    const entryY = -.14 * height;
    const alongFlight = (position) => sample(entryX + (x - entryX) * position, entryY + (hover - entryY) * position);
    const inboundTime = Math.hypot(x - entryX, hover - entryY) / .81;
    const dropTime = Math.abs(hover - nodeY) / .81;
    const easeTime = (cruiseTime) => Math.min(65, cruiseTime / 2);
    const flight = inboundTime + easeTime(inboundTime);
    const drop = dropTime + 2 * easeTime(dropTime);
    const expansion = flight + 700;
    const trailContrast = (fraction) => {
      const y = hover + (nodeY - hover) * fraction;
      return sample(x, y) - sample(x + 12, y);
    };
    await go(inboundTime * .7);
    const incoming = alongFlight(.7);
    const trail = alongFlight(.63);
    await go(flight + 12);
    const small = sample(x + size * .72, hover);
    const hovering = sample(x, hover);
    await go(expansion);
    const expanded = sample(x + size * .72, hover);
    const hoverTrail = alongFlight(.85);
    await go(expansion + drop * .5);
    const dropping = sample(x, (hover + nodeY) / 2);
    const descendingHalo = sample(x + size * .72, (hover + nodeY) / 2);
    const descendingTrail = trailContrast(.23);
    await go(expansion + drop + 22);
    const landingTrail = trailContrast(.74);
    const exitOffset = 5;
    const spacing = canvas.clientWidth / 21;
    const days = [...document.querySelectorAll('.day')];
    const today = days.findIndex((day) => day.hasAttribute('aria-current'));
    const yAt = (day) => {
      const left = Math.floor(day);
      const fraction = day - left;
      const getY = (offset) => parseFloat(days[today + offset].style.translate.split(' ')[1]);
      return getY(left) + (getY(left + 1) - getY(left)) * fraction ** 2 * (3 - 2 * fraction);
    };
    const exitTime = window.glowTravelTime((day) => [day * spacing, yAt(day)], -1, exitOffset);
    await go(expansion + drop + exitTime + 65);
    const leaving = sample(canvas.clientWidth * (.5 + exitOffset / 21), yAt(exitOffset));
    await window.finishGlow();
    elapsed = 0;
    window.traverse(8, [.99, hover < nodeY ? .44 : .31, .45]);
    const reverseEntryY = height * (hover < nodeY ? 1.14 : -.14);
    const reverseFlight = Math.abs(hover - reverseEntryY) / .81;
    await go(reverseFlight + easeTime(reverseFlight) + 700 + drop * .35);
    const reversingTrail = trailContrast(.12);
    await window.finishGlow();
    return { incoming, trail, small, hovering, expanded, hoverTrail, dropping, descendingHalo, descendingTrail, landingTrail, leaving, reversingTrail };
  });
  assert.ok(landing.trail > 35, JSON.stringify(landing));
  for (const phase of ['hoverTrail', 'descendingTrail', 'landingTrail', 'reversingTrail']) {
    assert.ok(landing[phase] > 30, JSON.stringify(landing));
  }
  assert.ok(landing.expanded > landing.small + 35, JSON.stringify(landing));
  assert.ok(landing.descendingHalo > landing.small + 20, JSON.stringify(landing));
  for (const phase of ['incoming', 'hovering', 'dropping', 'leaving']) {
    assert.ok(landing[phase] > 165, JSON.stringify(landing));
  }

  const ripple = await page.evaluate(async () => {
    const find = (selector) => document.querySelector(selector);
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const canvas = find('#graph');
    const context = canvas.getContext('2d');
    const stage = canvas.getBoundingClientRect();
    const today = find('[aria-current="date"]');
    const sample = () => {
      const neighbours = [today.previousElementSibling, today.nextElementSibling];
      return neighbours.reduce((sum, day) => {
        const box = day.getBoundingClientRect();
        const x = Math.round(box.left + box.width / 2);
        const y = Math.round(box.top - stage.top + 21);
        const rgba = context.getImageData(x - 2, y - 5, 5, 11).data;
        return sum + rgba.reduce((total, value, index) => total + (index % 4 === 3 ? value : 0), 0);
      }, 0);
    };
    today.click();
    await frame();
    const before = sample();
    find('.log-row').click();
    find('dialog [type="submit"]').click();
    for (let tries = 0; find('dialog').open; tries++) {
      if (tries === 90) throw new Error('Log save did not finish');
      await frame();
    }
    window.advanceDayTrack(140);
    await frame();
    return { before, after: sample() };
  });
  assert.ok(ripple.after > ripple.before + 100);
});

test('Beacon Landing eases into place, blooms while still, and fades as it travels away', async (t) => {
  const page = await openDayTrack(t);
  const result = await page.evaluate(async () => {
    const { paintGraph } = await import('/graph.js');
    const canvas = document.createElement('canvas');
    const width = canvas.width = 1440;
    const height = canvas.height = 540;
    const spacing = 60;
    const baseline = height * .56;
    const pointAt = (index) => ({ index, x: width / 2 + index * spacing, y: baseline, count: 0, power: 0 });
    const wave = {
      kind: 'beacon-landing', started: 0, anchor: 0, side: -1, direction: 1, to: 12, entry: { day: -12, y: -1 },
    };
    const frame = {
      width, height, spacing, baseline, ratio: 1, today: 100, drawerGlow: {}, pointAt, wave,
      points: Array.from({ length: 17 }, (_, index) => pointAt(index - 8)),
      colors: { accent: '#9bfae2', secondary: '#aaa1ff', spark: '#efbaf4' },
    };

    const context = canvas.getContext('2d');
    const createGradient = context.createRadialGradient.bind(context);
    const gradients = [];
    context.createRadialGradient = (x, y, inner, endX, endY, radius) => {
      const gradient = createGradient(x, y, inner, endX, endY, radius);
      const sample = { x, y, radius };
      gradients.push(sample);
      const add = gradient.addColorStop.bind(gradient);
      gradient.addColorStop = (position, color) => {
        if (position === 0) sample.alpha = parseInt(color.slice(-2), 16);
        add(position, color);
      };
      return gradient;
    };

    function draw(now) {
      gradients.length = 0;
      paintGraph(canvas, { ...frame, now });
      const [halo, core] = gradients.slice(-2);
      const outer = gradients.at(-3);
      const bloom = outer?.alpha > 0 && outer.x === core.x && outer.y === core.y ? outer : null;
      return { ...core, halo: halo.radius, bloom: bloom?.radius ?? 0, brightness: bloom?.alpha ?? 0 };
    }

    paintGraph(canvas, { ...frame, now: 0 });
    const hover = wave.motion.arrival.length / .81;
    const drop = hover + 700;
    const landing = wave.motion.visitFrom / .81;
    return {
      approach: [-170, -150, -20, 0].map((offset) => draw(hover + offset)),
      gathering: [0, 175, 350, 525, 699, 700].map((offset) => draw(hover + offset)),
      descent: [0, 20, 40].map((offset) => draw(drop + offset)),
      departure: [-40, -20, 0, 20, 40, 200, 350, 500].map((offset) => draw(landing + offset)),
    };
  });

  const { approach, gathering, descent, departure } = result;
  const moved = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
  assert.ok(moved(approach[0], approach[1]) > 15 && moved(approach[2], approach[3]) < 2);
  assert.ok(gathering.every((sample) => moved(sample, gathering[0]) < .01));
  for (const property of ['radius', 'halo', 'bloom', 'brightness']) {
    assert.ok(gathering.slice(1, 5).every((sample, index) => sample[property] > gathering[index][property]), property);
    assert.ok(Math.abs(gathering[4][property] - gathering[5][property]) < .01, property);
    assert.ok(gathering[5][property] > departure[2][property], property);
    assert.ok(departure.slice(5).every((sample, index) => sample[property] < departure[index + 4][property]), property);
    assert.equal(departure.at(-1)[property], gathering[0][property]);
  }
  assert.ok(moved(descent[0], descent[1]) < 2 && moved(descent[1], descent[2]) > 3);
  assert.ok(moved(departure[0], departure[1]) > 3 && moved(departure[1], departure[2]) < 2);
  assert.ok(departure[3].x > departure[2].x && departure[4].x > departure[3].x);
  assert.ok(moved(departure[2], departure[3]) < 2 && moved(departure[3], departure[4]) > 3);
});

test('Beacon Landing bloom fades before the upper and lower graph edges', async (t) => {
  const page = await openDayTrack(t);
  const cases = await page.evaluate(async () => {
    const { paintGraph } = await import('/graph.js');
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    const colors = { accent: '#9bfae2', secondary: '#aaa1ff', spark: '#efbaf4' };

    function sample(width, height, nodeFraction, side, descent = 0) {
      canvas.width = width;
      canvas.height = height;
      const speed = .81 * width / 1440;
      const x = width / 2;
      const nodeY = height * nodeFraction;
      const pointAt = (index) => ({ index, x: x + index * 61, y: nodeY, count: 0, power: 0 });
      const wave = {
        kind: 'beacon-landing', anchor: 0, side, direction: 1, to: 20,
        entry: { day: -20, y: 0 }, started: 0,
      };
      const frame = {
        width, height, ratio: 1, points: [-1, 0, 1].map(pointAt), pointAt, colors,
        today: 100, baseline: height * .56, spacing: 61, wave, now: 0,
        drawerGlow: {},
      };
      paintGraph(canvas, frame);
      frame.now = 700 + (wave.motion.arrival.length + wave.motion.descent.length * descent) / speed;
      paintGraph(canvas, frame);

      const alpha = (column, row) => context.getImageData(column, row, 1, 1).data[3];
      const core = context.getImageData(x, 0, 1, height).data;
      let center = 0;
      for (let row = 1; row < height; row++) {
        if (core[row * 4 + 3] > core[center * 4 + 3]) center = row;
      }
      return {
        lift: (center - nodeY) * side,
        core: alpha(x, center),
        halo: alpha(x + Math.round(height * .085), center),
        top: alpha(x, Math.floor(height * .05)),
        bottom: alpha(x, Math.ceil(height * .96)),
      };
    }

    return [[1440, 648], [390, 330]].map(([width, height]) => ({
      width,
      above: sample(width, height, .28, -1),
      below: sample(width, height, .72, 1),
      descendingFromBelow: sample(width, height, .127, 1, .81),
    }));
  });

  for (const result of cases) {
    for (const bloom of [result.above, result.below]) {
      assert.ok(bloom.lift > 20 && bloom.core > 200 && bloom.halo > 35, JSON.stringify(result));
    }
    assert.ok(result.descendingFromBelow.core > 200, JSON.stringify(result));
    for (const bloom of [result.above, result.below, result.descendingFromBelow]) {
      assert.equal(bloom.top + bloom.bottom, 0, JSON.stringify(result));
    }
  }
});
