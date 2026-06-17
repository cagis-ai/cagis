import { cn } from "@/lib/utils";

export function Table({ className, ...p }: any) {
  return (
    <div className="w-full overflow-x-auto">
      <table className={cn("w-full text-sm", className)} {...p} />
    </div>
  );
}
export function THead({ className, ...p }: any) {
  return <thead className={cn("text-left text-xs uppercase tracking-wide text-muted-foreground", className)} {...p} />;
}
export function TBody(p: any) {
  return <tbody {...p} />;
}
export function TR({ className, ...p }: any) {
  return <tr className={cn("border-b last:border-0", className)} {...p} />;
}
export function TH({ className, ...p }: any) {
  return <th className={cn("px-3 py-2 font-medium", className)} {...p} />;
}
export function TD({ className, ...p }: any) {
  return <td className={cn("px-3 py-3 align-middle", className)} {...p} />;
}
