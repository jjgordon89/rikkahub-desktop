import { useQuery, useQueryClient } from "@tanstack/react-query";

import api from "~/services/api";
import type { FontCatalog } from "~/types/font";

// Font catalog query (staleTime=Infinity; callers explicitly invalidate after upload/delete).
export const FONT_CATALOG_QUERY_KEY = ["fonts", "catalog"] as const;

export function useFontCatalog() {
  return useQuery({
    queryKey: FONT_CATALOG_QUERY_KEY,
    queryFn: () => api.get<FontCatalog>("fonts/list"),
    staleTime: Infinity,
  });
}

export function useInvalidateFontCatalog() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: FONT_CATALOG_QUERY_KEY });
}
