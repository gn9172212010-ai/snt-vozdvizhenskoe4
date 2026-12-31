export const menu = {
    news: "📝 Предложить новость", announcements: "📢 Объявление", photo: "📷 Загрузить фото",
    fees: "💳 Управление взносами", voting: "🗳 Голосования", help: "❓ Помощь", home: "Главное меню",
    back: "Назад", cancel: "Отмена", status: "Статус"
};

export function keyboard(canPost, canManageFees, editing = false, canManageVoting = false) {
    const rows = [];
    if (editing) {
        if (canPost) rows.push([menu.photo]);
        rows.push([menu.back, menu.cancel, menu.status]);
    }
    else {
        if (canPost) rows.push([menu.news, menu.announcements], [menu.photo]);
        if (canManageFees) rows.push([menu.fees]);
        if (canManageVoting) rows.push([menu.voting]);
        rows.push([menu.help, menu.status]);
    }
    rows.push([menu.home]);
    return { keyboard: rows.map(row => row.map(text => ({ text }))), resize_keyboard: true, is_persistent: true };
}
