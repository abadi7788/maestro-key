import { getCurrentUser } from "@/lib/auth";
import { isAdminRole } from "@/lib/roles";
import { redirect } from "next/navigation";
import ReportsView from "./ReportsView";
export const dynamic = "force-dynamic";

export default async function ReportsPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/login?next=/reports");
  if (!isAdminRole(user.role)) redirect("/sale");
  return <ReportsView/>;
}
