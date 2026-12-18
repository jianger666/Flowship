"use client";

import { RouteErrorFallback } from "@/components/ui/route-error-fallback";

const RootError = ({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) => <RouteErrorFallback error={error} reset={reset} />;

export default RootError;
