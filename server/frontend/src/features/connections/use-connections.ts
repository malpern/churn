import { useQuery, useQueryClient } from "@tanstack/react-query";

import { fetchConnections } from "@/api/client";
import type { Connection } from "@/api/types";
import { useAuth } from "@/features/auth/AuthProvider";

const QUERY_KEY = ["connections"];

/** The optional accounts churn can use. Administrators only; everyone else gets nothing. */
export function useConnections() {
  const { session } = useAuth();
  const isAdmin = session?.authenticated === true && session.user.isAdmin;
  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: fetchConnections,
    enabled: isAdmin,
    staleTime: 5 * 60_000,
  });
  return { connections: isAdmin ? query.data?.connections : undefined, error: query.error, refetch: query.refetch };
}

/** Take in a changed list, and look again at everything a connection adds to. */
export function useConnectionsChanged() {
  const queryClient = useQueryClient();
  return (data?: { connections: Connection[] }) => {
    if (data) queryClient.setQueryData(QUERY_KEY, data);
    else void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    for (const key of ["ratings", "film-ideas", "title-notes", "guides", "guide", "search", "trailer", "person", "tmdb-settings"]) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  };
}
