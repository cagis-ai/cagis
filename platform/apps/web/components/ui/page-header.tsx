import { cn } from "@/lib/utils";

// Consistent page header for every dashboard screen: an optional icon chip, a title, a one-line
// description, and an optional actions slot on the right. Keeps spacing + typography uniform.
export function PageHeader({
  title, description, icon: Icon, actions, className,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  icon?: any;
  actions?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("mb-6 flex items-start justify-between gap-4", className)}>
      <div className="flex items-start gap-3">
        {Icon && (
          <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
            <Icon className="h-5 w-5" />
          </div>
        )}
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{title}</h1>
          {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
        </div>
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}
