import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  STUDY_DURATIONS,
  formatCountdown,
  formatStudiedTime,
  isRevisionTask,
  memoryPreview,
  remainingSeconds,
  revisionNudge,
  trendBarPercent,
  weeklyHeadline,
  revisionTaskPreview,
  validateStudyTopic,
} from './studySession.js'

test('vague topics ask for clarification, messy real topics pass', () => {
  for (const topic of ['study', 'padhai', 'kuch bhi', '  ', 'ab']) {
    assert.equal(validateStudyTopic(topic).valid, false, topic)
  }
  const messy = validateStudyTopic('  bhai physics   chapter 5 padhna h kal exam h ')
  assert.equal(messy.valid, true)
  assert.equal(messy.value, 'bhai physics chapter 5 padhna h kal exam h')
  assert.equal(validateStudyTopic('', { hasTask: true }).valid, true)
})

test('5-minute quick revision is a permanent duration option', () => {
  assert.deepEqual(STUDY_DURATIONS, [5, 15, 25, 45, 60])
  assert.equal(formatCountdown(5 * 60), '05:00')
})

test('countdown and studied time formatting', () => {
  assert.equal(formatCountdown(1500), '25:00')
  assert.equal(formatCountdown(61), '01:01')
  assert.equal(formatCountdown(-5), '00:00')
  assert.equal(formatStudiedTime(45), '45 seconds')
  assert.equal(formatStudiedTime(1500), '25 minutes')
})

test('remaining time survives refresh via server endsAt', () => {
  const now = Date.parse('2026-12-29T10:00:00Z')
  assert.equal(remainingSeconds({
    status: 'studying', endsAt: '2026-12-29T10:10:00Z', durationMinutes: 25,
  }, now), 600)
  assert.equal(remainingSeconds({
    status: 'paused', remainingSeconds: 321, durationMinutes: 25,
  }, now), 321)
  assert.equal(remainingSeconds({ status: 'ready', durationMinutes: 45 }, now), 2700)
})

test('remaining time never exceeds the chosen duration (clock skew clamp)', () => {
  const now = Date.parse('2026-12-29T10:00:00Z')
  // Live test showed 16:48 on a 15-minute session: endsAt 1008s ahead.
  assert.equal(remainingSeconds({
    status: 'studying', endsAt: '2026-12-29T10:16:48Z', durationMinutes: 15,
  }, now), 900)
  assert.equal(remainingSeconds({
    status: 'paused', remainingSeconds: 1008, durationMinutes: 15,
  }, now), 900)
  assert.equal(formatCountdown(remainingSeconds({
    status: 'studying', endsAt: '2026-12-29T10:16:48Z', durationMinutes: 15,
  }, now)), '15:00')
})

test('confirmation previews say exactly what will be created or saved', () => {
  const session = {
    topic: 'Physics chapter 5',
    report: { score: 3, totalQuestions: 5, weakTopics: ['Friction', 'Units'] },
  }
  assert.match(revisionTaskPreview(session), /tomorrow, 9:00 AM/)
  assert.match(revisionTaskPreview(session), /Friction, Units/)
  assert.match(memoryPreview(session), /Personal Memory/)
  assert.match(memoryPreview(session), /3\/5/)
})

test('revision tasks are labelled and overdue revisions nudge (Phase C2)', () => {
  const task = {
    title: 'Revise Physics', description: 'Revision from your study session report (2/5).',
    status: 'pending', dueAt: '2026-12-29T03:30:00Z',
  }
  assert.equal(isRevisionTask(task), true)
  assert.equal(isRevisionTask({ title: 'Buy milk', description: '' }), false)
  assert.match(revisionNudge(task, new Date('2026-12-31T10:00:00')), /overdue/)
  assert.equal(revisionNudge({ ...task, status: 'completed' }), null)
})

test('weekly headline and trend bars are honest with no data (Phase C2)', () => {
  assert.match(weeklyHeadline({ hasData: false }), /first session/)
  assert.match(
    weeklyHeadline({ hasData: true, completedSessions: 3, averageScore: 4 }),
    /3 sessions this week, average 4\/5/,
  )
  assert.equal(trendBarPercent({ studiedSeconds: 450 }, 900), 50)
  assert.equal(trendBarPercent({ studiedSeconds: 450 }, 0), 0)
})
