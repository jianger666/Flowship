"use client";

import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";

import { Button } from "@/components/ui/button";

interface Props {
  children: ReactNode;
  title?: string;
  resetKey?: string | number;
}

interface State {
  hasError: boolean;
  message: string;
}

export class SectionErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, message: "" };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error?.message || "组件渲染异常",
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[SectionErrorBoundary]", error, info.componentStack);
  }

  componentDidUpdate(prevProps: Props): void {
    if (
      this.state.hasError &&
      prevProps.resetKey !== undefined &&
      prevProps.resetKey !== this.props.resetKey
    ) {
      this.setState({ hasError: false, message: "" });
    }
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, message: "" });
  };

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    return (
      <div className="flex h-full min-h-[200px] w-full items-center justify-center p-4">
        <div className="w-full max-w-sm rounded-lg border border-border bg-card p-5 text-card-foreground shadow-sm">
          <div className="mb-2 flex items-center gap-2 text-destructive">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span className="text-sm font-medium text-foreground">
              {this.props.title ?? "局部区域渲染异常"}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground break-words">
            {this.state.message}
          </p>
          <div className="mt-4">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={this.handleReset}
            >
              <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
              重新渲染
            </Button>
          </div>
        </div>
      </div>
    );
  }
}
