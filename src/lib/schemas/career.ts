import { z } from 'zod'

// OpenAI strict Structured Outputs requires every property to be required,
// and does not need JSON Schema defaults. The model uses “—” when unknown.
const CareerRecommendationModelSchema = z.object({
  title: z.string(),
  description: z.string(),
  onetId: z.string(),
  whyItMatches: z.string(),
  jobGrowth: z
    .string()
    .describe('Brief job outlook: growth category or career trend; estimates OK'),
  salaryRange: z
    .string()
    .describe('Typical pay e.g. median or range; estimates OK if exact figures unknown'),
})

/**
 * Local parsing remains tolerant of older results without pay/outlook fields.
 * The O*NET mirror supplies those values whenever it has the occupation.
 */
export const CareerRecommendationAiOutputSchema = CareerRecommendationModelSchema.extend({
  jobGrowth: CareerRecommendationModelSchema.shape.jobGrowth.default('—'),
  salaryRange: CareerRecommendationModelSchema.shape.salaryRange.default('—'),
})

export const CareerRecommendationSchema = CareerRecommendationAiOutputSchema.extend({
  slug: z.string().nullable()
    .optional(),
  riasecCodes: z.array(z.string()).optional(),
  hasScene: z.boolean().optional(),
})

export const CareersResponseSchema = z.object({
  careers: z.array(CareerRecommendationModelSchema),
})

export type CareerRecommendation = z.infer<typeof CareerRecommendationSchema>
export type CareersResponse = z.infer<typeof CareersResponseSchema>
