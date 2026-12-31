import { redirect } from "next/navigation";
import { Overview } from "@/components/Overview";

export default async function Home({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const { tab } = await searchParams;
  if (tab === "tokens") redirect("/tokens");
  return <Overview section={tab} />;
}
