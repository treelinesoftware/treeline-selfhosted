'use strict';
// Help topics, in the same simple formatting as knowledge base articles.
// Topics marked admin show only to team admins.
const HELP = [
  { id: 'start', title: 'Getting started', body: `TaskTracker has three levels:

- **Teams** are groups of people. You only see the teams you belong to.
- **Projects** belong to a team. Everyone in the team can see and work on them.
- **Tasks** belong to a project. A task can have subtasks, files and comments.

## The menu
- **Home** shows your counts, next tasks, unread messages, project progress and recent activity.
- **My tasks** lists everything assigned to you, across all projects.
- **Inbox** holds messages and notices of new assignments.
- **All tasks** lists open tasks from every project you can see.
- **People** shows how much work each teammate has.
- **Knowledge base** holds your team’s articles.
- **Favorites** and your teams’ projects come next. Click a team’s name to see its members.

## Keyboard
- **Q** adds a task from anywhere.
- **Enter** in an Add task box adds the task and stays ready for the next one.
- **Esc** closes the open task.` },
  { id: 'tasks', title: 'Tasks and subtasks', body: `## Adding tasks
1. Open a project and type in **Add task…** under any section.
2. Press Enter. The box stays ready for another.

Paste a list to add one task per line. Press **Q** to add a task to any project.

## Add a task in one line
In the box that **Q** opens, type everything at once, such as \`Fix login page friday 2h #website @lee !high\`. The fields below fill in as you type, so you can check or change them.

- **Date**: today, tomorrow, friday, next friday, next week, in 3 days, dec 20 or 12/20.
- **Estimate**: 2h, 30m or 1h 30m.
- **Repeat**: every day, every weekday, every friday, monthly.
- **#project** and **@person**: the start of the name is enough. **@me** is you.
- **!high**, **!medium** or **!low** for the priority.

Dates, estimates and repeats are read only at the end of the line. If a word was taken by mistake, click **Keep it as typed**.

## Task details
Click a task to open it. There you can set the assignee, start and due dates, priority, labels, section and project, and write a description. Changes save by themselves when you leave a field.

## Estimates
Type how long a task should take in **Estimate**, such as 2 (hours), 1.5, 30m or 1h 30m. List and Board sections show the estimated work left. If subtasks have estimates, their total is used instead of the parent’s own, so nothing is counted twice.

## Subtasks
Click the small arrow beside a task in the List view, or open the task and use **Add subtask…**. A subtask has its own assignee, dates, files and comments. Subtasks always move with their parent task.

## Repeating tasks
Open a task and set **Repeats**, for example every week or every month. When you complete it, the next one is added with the new due date, along with its description, assignee, priority and subtasks. Comments and files stay with the completed one.

- If you finish late, dates already past are skipped.
- Moving the due date also moves the ones after it.
- To stop, set **Repeats** to **Does not repeat**, or delete the open task.
- Completed one by mistake? Click its check mark again. The next one is removed if nobody has worked on it.

## Files
Open a task and use **Attach files**, or drop files onto the open task. Each file can be up to 25 MB. Everyone in the team can open them.

## Moving a task to another project
- Open the task and change **Project**. Choose **New project…** to create one on the spot.
- Or drag the task onto a project in the menu.
- Or open the destination project and click **Move tasks here** to pick several.

Subtasks, comments and files move along. Tasks can only move between projects of the same team.` },
  { id: 'waiting', title: 'Tasks that wait on others', body: `Use this when one task cannot start until another is done.

1. Open the task that has to wait.
2. Under **Waiting on**, click **Add a task to wait on** and choose the one that must be finished first. It can be in another project of the same team.

The task shows **Waiting** until everything it waits on is done. Then its assignee gets an Inbox notice that it is ready to start. You can still complete a waiting task; nothing is locked.

## Date clashes
**Date clash** means the task is planned to start before something it waits on is due. A task with no start date is judged by its due date. Open it and click **Move to…** to start it the day after, for the same number of days.

In the **Timeline**, arrows run from each task to the ones waiting on it. Red arrows mark clashes. Both tasks need dates for an arrow to show, and tasks in other projects are not drawn.` },
  { id: 'search', title: 'Search', body: `The box at the top searches everything you can see: projects, tasks, comments, knowledge base articles, your own messages, ideas and file names.

- Results appear as you type. Press Enter to see them all on one page.
- With several words, each one has to match.
- Completed tasks and archived projects are included.

Search looks at file names, not inside the files. Messages between other people never appear.` },
  { id: 'views', title: 'Project views', body: `Every project has these tabs:

- **List**: tasks by section. Drag to reorder.
- **Board**: a column for each section. Drag a card to another column.
- **Calendar**: tasks on their due date. Drag one to another day to change the date, or click + on a day to add a task.
- **Timeline**: a Gantt chart. Drag a bar to move a task, or drag its ends to change the start or due date. Click an empty row to schedule a task. White along the bottom of a bar shows how many subtasks are done.
- **Completed**: finished tasks, newest first.
- **Messages**: messages about this project that you sent or received.
- **Knowledge base**: articles that belong to this project.

**My tasks** has List, Board, Calendar and Completed views covering all your projects.

## Favorites
Click ☆ beside a project’s name, or on a card in the My tasks board. Starred projects stay at the top of your menu. Favorites are yours alone; teammates do not see them.

## Sections
Click ⋯ beside a section to rename, move or delete it. Deleting a section keeps its tasks and moves them to the first remaining section.` },
  { id: 'templates', title: 'Project templates', body: `Click **+** beside your team’s name to create a project, then choose what to start from. Templates come with sections and tasks already filled in.

- Set the **Start date** to have the task dates worked out for you. Clear it to leave dates out.
- Everything in the new project is yours to change. The template stays as it was.

## Saving your own
1. Open a project and click **Project settings**.
2. Click **Save as template** and give it a name.

It appears under **Saved by your team** for everyone in the team. People, comments, files and tasks linked to GitHub are left out. The person who saved it, or a team admin, can delete it from the New project window.` },
  { id: 'filters', title: 'Labels and filters', body: `## Labels
Open a task and type in **Add a label**, such as bug or content, then press Enter. Labels your team already uses are suggested. Labels from GitHub issues show too, but can only be changed on GitHub.

## Filters
Click **Filter** in a project or My tasks to show only some tasks, by assignee, priority, label or due date. **All tasks** in the menu does the same across every project.

- Click **Save filter** to keep one you use often. Pick it again from **Saved filters** in any project.
- Saved filters are yours alone.
- A filter stays on while you switch between views, and clears when you open another project.
- A new task that does not match the filter is added, but stays hidden until you clear it.` },
  { id: 'ideas', title: 'Brainstorming', body: `A project can have a shared ideas panel on the right. Projects made from the **Brainstorming** or **Content calendar** template have it already. For any other project, turn it on in **Project settings**.

- Click **+** to add an idea. Press Enter, and keep typing for the next one.
- Everyone in the team can add ideas and see each other’s, usually within 5 seconds.
- Click **▲** to vote. The ideas with the most votes move to the top.
- Click **Make it a task** to add an idea to the project’s first section. The idea stays, with a link to its task.

Use the **Ideas** button at the top of the project to hide or show the panel. You can edit your own ideas. You or a team admin can delete them.` },
  { id: 'completed', title: 'Completed tasks', body: `Completed tasks are hidden from the everyday views, but never deleted.

- Open the **Completed** tab in a project to see everything finished there, with who completed it.
- Open **My tasks**, then **Completed**, for tasks that were yours or that you completed.
- Tick **Show completed** to show them in the List, Board, Calendar and Timeline views.

To reopen a task, click its green check mark.

No name is shown when a task was completed on GitHub, or before TaskTracker started recording names.` },
  { id: 'inbox', title: 'Inbox and messages', body: `- Click **New message** in your Inbox to write to anyone in your teams.
- To tie a message to a project, start it from the project’s **Messages** tab.
- To tie it to a task, open the task and click **Message someone about this**.

## Notices
Your Inbox also tells you when:

- someone assigns you a task
- someone comments on a task you are assigned to, added, or commented on before
- someone mentions you in a comment
- a task is due the next day, or has become overdue
- everything your task was waiting on is done

Reminders arrive once each morning, after 7. If nobody is assigned, they go to the person who added the task.

## Mentioning someone
Type **@** in a comment and pick a teammate. They get a notice even if they are not involved in the task.

## Who can see messages
Only you and the other person. The Messages tab in a project shows each person just the messages they sent or received. Use **comments** on a task for things the whole team should see.

Deleting a message removes it for you. The other person keeps their copy. TaskTracker does not send email.` },
  { id: 'people', title: 'People and workload', body: `**People** shows each teammate’s open tasks:

- **Overdue**: past the due date.
- **Due in the next 7 days**: includes today.
- **Later or no due date**: everything else.

Longer bars mean more tasks. Click the arrow beside a name to see the tasks, and change an assignee there to even things out. **Unassigned** lists work nobody has picked up.

The count includes subtasks and leaves out archived projects. 

## Hours
Click **Hours** at the top to compare estimated work instead of the number of tasks. A line under each person shows when the work that is overdue or due in the next 7 days is more than they can do in a week.

- Everyone starts at 40 hours a week. Click **Change** to set yours. Team admins can change it for anyone in their team.
- Tasks without an estimate are listed as a count, because their hours are unknown.` },
  { id: 'report', title: 'Weekly status report', body: `**Status report** in the menu shows each project’s week, Monday to Sunday: what was completed, what is overdue and what is coming up. Choose one project or all of them, and use the arrows to look at earlier weeks.

Click **Add status** on a project to mark it On track, At risk or Off track and write a short summary. Each week has its own, and everyone in the team can edit it.

## Sharing it
- **Copy as text** for an email or chat.
- **Print or save as PDF** opens your browser’s print window.
- **Save to knowledge base** keeps a copy your team can read later. With more than one team, choose a team or project first.

Team admins get an Inbox notice each Monday morning when the report for the week before is ready. Earlier weeks use the due dates tasks have now, and leave out tasks that were deleted.` },
  { id: 'kb', title: 'Knowledge base', body: `Use articles for things worth keeping: how something works, decisions, steps people keep asking about.

- **Knowledge base** in the menu lists the articles from all your projects. Search, or filter by project.
- The **Knowledge base** tab in a project lists just that project’s articles.

Everyone in the team can read and edit articles. The author and team admins can delete them.

If someone saves a change while you are editing, TaskTracker tells you instead of overwriting their work. Text you have not saved is kept until you close the browser tab.

## Formatting
\`\`\`
# Heading
- list item
1. numbered step
**bold**  and  \`code\`
[link text](https://example.com)
> quote
\`\`\`` },
  { id: 'plan', title: 'Plan my week', body: `**Plan my week** lists your tasks with no date beside the next seven days. Drag a task onto a day to make it due then, or choose the day on the task itself, which also works on a phone. Drag it back to the list to clear its date. A task with a start date keeps its length.

Each day adds up the estimates of the tasks due that day and compares them with a fifth of your weekly hours, which you set under **Hours** on the People page. Overdue tasks stay at the top of the list until you give them a new day.

It starts with your own tasks and the ones nobody has picked up. Use the menu at the top to see only yours, or everyone’s. Planning an unassigned task does not assign it to you; click the circle on the task to do that.` },
  { id: 'keys', title: 'Keyboard shortcuts', body: `Press **?** to see them at any time. They do not work while you are typing in a box.

- **Q** adds a task, and **/** goes to search.
- **J** and **K** move down and up the tasks on the page. **Enter** opens the chosen one and **X** completes it.
- **G** then a letter goes to a page: **H** Home, **M** My tasks, **P** Plan my week, **I** Inbox, **A** All tasks, **R** Status report, **K** Knowledge base.
- **Esc** closes the open task.
- **Z** undoes the last change. Ctrl+Z works too.` },
  { id: 'fields', title: 'Custom fields', body: `Custom fields keep extra details on every task in a project, such as client, cost or version. Open the project and click **Fields and rules**, then **Add field**.

A field can be text, a number, a date, a choice from a list, or yes or no. Fill it in on the open task. Fields you choose to show also appear on tasks in lists and boards, and each section shows the total of its number fields.

- **Filter** has a menu for each choice and yes or no field. These are not part of saved filters.
- Search finds tasks by their text and number fields.
- If a task moves to another project, it keeps the values of fields that have the same name and type there.
- Templates and repeating tasks carry fields along. Fields are never sent to GitHub.
- Anyone in the team can add and change fields. A deleted field goes to the **Trash** with its values.` },
  { id: 'rules', title: 'Automatic rules', body: `A rule does something for you when a task changes, such as “When a task is put in Done, complete it.” Open the project and click **Fields and rules**, then **Add rule**.

**When** a task is added, put in a section, completed, given a label, a priority or an assignee, or has a custom field set. You can limit a rule to tasks whose name contains certain words.

**Then** move it, complete it, assign it, set its priority, add a label, give it a due date if it has none, set a custom field, or tell someone in their Inbox. A rule can do up to five things.

- A message tells you when your change set off a rule. **Undo** takes back what the rule did too.
- Rules also run when GitHub brings in a new issue or a change. With two-way sync on, a rule that completes a task closes its issue.
- Rules act on changes from now on, not on tasks that are already there. They do not apply to subtasks.
- One rule can set off another, but each runs only once per change.
- If a rule uses a section, person or field that is gone, it stops and says so until you edit it.
- Anyone in the team can add, change and turn off rules.` },
  { id: 'bulk', title: 'Change many tasks at once', body: `Click **Select** in a project’s list or board, in **My tasks** or in **All tasks**, then tick the tasks. Shift and click ticks everything in between. You can also hold Ctrl (Cmd on a Mac) and click a task to start.

The bar at the top then completes, assigns, dates, labels, moves or deletes all of them. In a project you can also set the section and custom fields.

- **Undo** puts all of them back. Moving tasks to another project cannot be undone this way; move them back instead.
- If some tasks cannot be changed, the rest still are, and a message says why.
- Subtasks always stay with their task, so they cannot change section or project.` },
  { id: 'overview', title: 'Projects overview', body: `**Projects** in the menu shows every project on one page: progress, open and overdue tasks, the next deadline, estimated work left, time logged, the latest status from the weekly report and the last activity. Sort it to see what needs attention first.` },
  { id: 'history', title: 'Activity and history', body: `The **Activity** tab of a project lists who changed what, newest first. **History** at the bottom of an open task shows the same for that task.

Changes made by rules, by GitHub and from the request form are marked as such. Changes made before 17 December 2026 were not recorded.` },
  { id: 'time', title: 'Time tracking', body: `## Logging time
Open a task and click **Start timer**. It keeps running while you do other things, and shows at the top of every page with a **Stop** button. Starting another timer stops the first one. You can also click **Add time** to type it in.

Open tasks show the time logged beside the estimate, and turn red when it goes over. Time on subtasks counts for their task too.

## The Time page
**Time** in the menu adds it up for a week or a month, for you or for everyone. Group it by task, project, person or any custom field: with a field called Client, you get the hours per client. **Download CSV** saves it for a spreadsheet.

Everyone in a team can see the time logged on its tasks. You can change your own entries, and team admins can change all of them.

## TimeTracker
If the site admin has set its address, **TimeTracker** is in the menu. On the Time page, click **Connect TimeTracker** and type your own TimeTracker login. You then see how long you were active on a day and which projects your windows were about, with a **Log time** button for each.

- A window counts for a project when its title has the project’s or its repository’s name.
- Only you see this, and nothing is logged until you click **Log time**.` },
  { id: 'import', title: 'Import from Asana or a spreadsheet', body: `Create a project or open one, then choose **More**, **Import tasks from a file** and pick a CSV file. Asana exports one from the project’s menu. In Excel or Google Sheets, save or download the sheet as CSV.

Check what each column holds, then click **Import**. Columns can go to custom fields, and new text fields are made for you if you like.

- Up to 2,000 rows at a time.
- Sections that do not exist are created. People are matched to team members by email or name.
- Rules do not run and nobody is notified.
- You get a list of anything that could not be read. **Undo** moves the imported tasks to the trash.
- Comments and files are not in a CSV file, so they do not come along.` },
  { id: 'calendar', title: 'Due dates in your calendar', body: `Click your initials at the top right, then **Calendar link**, to get a private address for your calendar app. Add it there as a subscribed calendar. There is one link for tasks assigned to you and one for every task you can see.

- Anyone with the link can read those tasks. **Replace link** makes a new one and stops the old one.
- The calendar app has to reach this server. While TaskTracker is only on your own network, online calendars such as Google’s cannot read it, and some apps refuse its self-made certificate.
- Calendar apps decide themselves how often they look for changes, often only a few times a day.` },
  { id: 'email', title: 'Email', body: `Once the site admin has set up email, TaskTracker sends you two kinds:

- **When something needs you:** assignments, comments, mentions, messages, requests and tasks that are ready to start. It waits two minutes first, and skips what you already read here.
- **A morning summary** after 7:00 of your overdue tasks and what is due in the next 7 days. No tasks, no email.

Click your initials at the top right, then **Email**, to turn either off.` },
  { id: 'trash', title: 'Undo and trash', body: `## Undo
After you complete, move or delete something, a message with an **Undo** button appears for a few seconds. Press **Z** to undo the last change at any time, and again for the one before it. That also covers edits to a task’s name, dates, assignee and other details, up to 30 changes back, until you reload the page.

If someone else has changed the same thing since, it is left alone and you are told.

## Trash
Deleted tasks, projects, articles, comments, files, ideas, time entries, custom fields and rules stay in the **Trash** for 30 days. Click **Restore** to put one back with everything that was in it: subtasks, comments, files and links to other tasks.

- Anyone in the team can restore tasks and files. Everything else except projects can be restored by whoever deleted them or a team admin. Projects can be restored by a team admin.
- If you deleted a comment and then its task, restore the task first.
- Files in the trash still take up space. A team admin can use **Delete forever** to free it.
- Restoring a task from GitHub starts syncing it again.

Deleted sections, saved filters, templates, messages and teams do not go to the trash.` },
  { id: 'github', title: 'GitHub', body: `A project linked to a GitHub repository shows its name at the top, with a **Sync now** button. Changes on GitHub arrive every 5 minutes.

## Pull requests and commits
Open a task that came from a GitHub issue to see the pull requests and commits that mention it, such as “Fixes #12”. In lists, a label shows whether its pull request is open, draft, merged or closed.

- Commits are read from the repository’s main branch, so work on other branches shows through its pull request.
- When a project is first read, TaskTracker looks at about the last 300 commits and the last 300 issues and pull requests.
- If a project says commits cannot be read, the team’s GitHub token needs read access to **Contents**.

## When two-way sync is on
- Completing a task closes its issue, and reopening it reopens the issue.
- Renaming a task or editing its description updates the issue.
- New tasks stay in TaskTracker until you open one and click **Create issue**.

Assignees, dates, priorities, sections, subtasks, comments and files are never sent to GitHub. Completing a pull request’s task does not close the pull request, and deleting a task leaves its issue alone.

If an issue changes on GitHub, its title, description and status replace what the task had.

A team admin can turn two-way sync on or off in **Project settings**.` },
  { id: 'account', title: 'Your account', body: `Click your initials at the top right to change your password or sign out. Changing your password signs you out on other devices.

**Forgot your password?** The site admin can send you a reset link. It works once and lasts 1 day.` },
  { id: 'admin', title: 'For team admins', admin: true, body: `## Sharing a project with a guest
Open the project, then choose **More** and **Share with a guest**. A guest sees only that project’s tasks, descriptions, comments and files, and can comment if you allow it. They do not see custom fields, estimates, time, GitHub details, activity, or anything else in the team. Moving a task into a shared project shows it to its guests.

## Request forms
Choose **More** and **Request form** in a project to get a link where anyone can ask for something without an account. Each request becomes a task in the section and with the label you choose. Add a rule on that label to assign it. The link only works for people who can reach this server.

## Email and TimeTracker
The site admin sets these up on the **Site admin** page. For Gmail, use an App Password. Send a test email to check it.

## Inviting people
1. Click your team’s name in the menu, then **Invite people**.
2. Enter their email and choose a role.
3. Copy the link and send it to them yourself. TaskTracker does not send email.

Each link works once and lasts 7 days. New people get a short tour and a checklist on their first visit.

## Roles
- **Member**: works on every project in the team, and can create projects and articles.
- **Team admin**: can also invite people, change roles, connect GitHub, and archive or delete projects.
- **Site admin**: can manage every team and account, reset passwords and create teams.

## Connecting GitHub
1. On the team page, click **Connect GitHub**.
2. Paste a fine-grained token with Issues: Read and write, Pull requests: Read-only and Contents: Read-only.
3. Click **Import repositories** and choose some. Each becomes a project with two-way sync on.

With two-way sync on, any team member’s changes appear on GitHub under the account that owns the token.

## Removing someone
Use **Remove** on the team page. Their tasks in the team become unassigned, and their account is kept.` },
];
