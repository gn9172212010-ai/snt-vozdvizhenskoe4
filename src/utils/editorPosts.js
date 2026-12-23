const files = import.meta.glob("../data/posts/*.json", { eager: true, import: "default" });

export const editorPosts = Object.entries(files).map(([path, post]) => {
    const id = path.split("/").pop().replace(/\.json$/, "");
    const [title, ...lines] = post.text.split("\n");
    const body = lines.join("\n").trim();
    const date = new Date(post.date);
    if (!["news", "announcements"].includes(post.section) || !title || Number.isNaN(date.getTime())) {
        throw new Error("Некорректный материал правления: " + id);
    }
    return { id, href: "/bulletin/" + id, title, body, description: body.slice(0, 160),
        section: post.section, date, photo: post.photo };
}).sort((a, b) => b.date - a.date);

export function mergeNews(existing) {
    return [...existing.map(item => ({ ...item, href: "/news/" + item.slug })),
        ...editorPosts.filter(post => post.section === "news")].sort((a, b) => b.date - a.date);
}