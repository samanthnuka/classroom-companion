// The reminder policy, in numbers. Change behaviour here first.
// (Quiet hours are per school and editable in the coordinator view.)
export const POLICY = {
  /** Never remind within this long of the student receiving the task. */
  graceAfterDeliveryHours: 1,
  /** Silent student (no reply at all): first nudge this long after the task was published. */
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
};
