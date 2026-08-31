import { z } from "zod";

export const ResolveInputSchema = z
  .object({
    url: z.string().url("url must be a valid absolute URL"),
    tmdb_id: z.string().trim().min(1).max(32).optional(),
    title: z.string().trim().min(1).max(300).optional(),
  })
  .strict();

export type ResolveInput = z.infer<typeof ResolveInputSchema>;

export const SubtitleSchema = z.object({
  lang: z.string(),
  url: z.string().url(),
});

export const StreamSchema = z.object({
  quality: z.string(),
  server: z.string(),
  stream_url: z.string().url(),
  audio: z.array(z.string()),
  subtitles: z.array(SubtitleSchema).optional(),
  size: z.string().optional(),
});

export const EpisodeSchema = z.object({
  episode: z.number().int().positive(),
  title: z.string().optional(),
  streams: z.array(StreamSchema),
});

export const SeasonSchema = z.object({
  season: z.number().int().positive(),
  episodes: z.array(EpisodeSchema),
});

export const ResolveResponseSchema = z.object({
  success: z.literal(true),
  tmdb_id: z.string().optional(),
  title: z.string(),
  streams: z.array(StreamSchema),
  seasons: z.array(SeasonSchema).optional(),
  execution_time_ms: z.number().int().nonnegative(),
});

export type Subtitle = z.infer<typeof SubtitleSchema>;
export type ResolvedStream = z.infer<typeof StreamSchema>;
export type ResolvedSeason = z.infer<typeof SeasonSchema>;
export type ResolveResponse = z.infer<typeof ResolveResponseSchema>;