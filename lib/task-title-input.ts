import { z } from 'zod'

/** The optional task title limit. The full text is preserved; its derived navigation label has a smaller limit. */
export const TASK_TITLE_MAX = 60

/** An explicit task title: one line, trimmed, 1 to TASK_TITLE_MAX characters. */
export const taskTitleInputSchema = z.string().trim().min(1).max(TASK_TITLE_MAX).refine(value => !/[\r\n]/.test(value))
