// The reminder policy, in numbers. Change behaviour here first.
// (Quiet hours are per school and editable in the coordinator view.)
export const POLICY = {
  /** Never remind within this long of the student receiving the task. */
  graceAfterDeliveryHours: 1,
  /** Silent student (no reply at all): first nudge this long after the task reached them. */
  silentNudgeAfterHours: 4,
  /** "Due soon" window before the deadline. */
  dueSoonHours: 18,
  /** Stuck student with no teacher reply: supportive check-in + escalate to the teacher. */
  blockedCheckInAfterHours: 3,
  /** Redo requested and nothing received. */
  revisionNudgeAfterHours: 24,
  /** Stop nagging this long after the deadline; it is now a conversation for the teacher. */
  overdueGiveUpHours: 48,
  /** Fatigue limits, counted across all of a student's tasks and subjects. */
  maxRemindersPerStudentPerDay: 2,
  minHoursBetweenReminders: 3,
  /** Local time after which the morning briefing is sent to teachers. */
  teacherDigestHour: 7,
  /** A student who moves section is given the new section's earlier tasks that fell due this recently, except work like what they already did. */
  catchUpDays: 30,
  /** ...and never more than this many in one move. */
  catchUpMax: 40,
  /** A student who moved in stays near the top of the new teachers' Talk to list for this long at most... */
  movedInDays: 14,
  /** ...and for at least this long, after which they leave it as soon as they have nothing left to catch up on. */
  movedInSettleDays: 2,
  /** A student keeps the teacher's written feedback in the app this long after the work was marked complete; then only the line in their log stays. */
  feedbackVisibleDays: 7,
  /** A cover request nobody has answered: the teacher who was asked is reminded after this long... */
  coverNudgeAfterHours: 24,
  /** ...and the coordinator who asked is told after this long, so she can ask someone else. */
  coverEscalateAfterHours: 48,
};
