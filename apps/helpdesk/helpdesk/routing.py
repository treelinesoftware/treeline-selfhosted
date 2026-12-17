"""Send tickets to the right team (by category) and, optionally, to the least-busy available person."""
from . import db


def team_for_category(category):
    if not category:
        return None
    for t in db.q("SELECT id, categories FROM teams ORDER BY id"):
        if category in [c.strip() for c in (t["categories"] or "").split(",")]:
            return t["id"]
    return None


def least_busy_member(team_id):
    """Available team member with fewest open tickets. Requesters (no ticket permissions) are skipped."""
    from .security import perms_for
    rows = db.q("SELECT u.id, u.role, (SELECT COUNT(*) FROM tickets t WHERE t.assignee_id=u.id "
                "AND t.status NOT IN ('resolved','closed')) open_n FROM team_members m JOIN users u ON u.id=m.user_id "
                "WHERE m.team_id=? AND u.disabled=0 AND COALESCE(u.available,1)=1 ORDER BY open_n, m.is_lead, u.id",
                (team_id,))
    for r in rows:
        p = perms_for(r["role"])
        if "ticket.update" in p and ("ticket.view_team" in p or "ticket.view_all" in p):
            return r["id"]
    return None


def route(ticket_id, category=None, actor="ai"):
    """Set category/team (if not already set by a person) and auto-assign when enabled."""
    t = db.one("SELECT * FROM tickets WHERE id=?", (ticket_id,))
    if not t:
        return
    if category and category in db.CATEGORIES and not t["category"]:
        db.ex("UPDATE tickets SET category=? WHERE id=?", (category, ticket_id))
    cat = t["category"] or category
    if t["team_id"] is None:
        team = team_for_category(cat)
        if team:
            db.ex("UPDATE tickets SET team_id=? WHERE id=?", (team, ticket_id))
            name = db.one("SELECT name FROM teams WHERE id=?", (team,))["name"]
            db.add_message(ticket_id, "system", f"Routed to team {name} ({cat}).", internal=1)
            db.audit(actor, "ticket_routed", {"ticket": ticket_id, "team": name, "category": cat})
            t["team_id"] = team
    if t["team_id"] and not t["assignee_id"] and db.get_setting("auto_assign") == "1":
        who = least_busy_member(t["team_id"])
        if who:
            db.ex("UPDATE tickets SET assignee_id=? WHERE id=?", (who, ticket_id))
            u = db.one("SELECT username FROM users WHERE id=?", (who,))["username"]
            db.add_message(ticket_id, "system", f"Assigned to {u} (auto, least busy available).", internal=1)
            db.audit(actor, "ticket_assigned", {"ticket": ticket_id, "to": u, "auto": True})
