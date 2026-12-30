"""Admin trigger for the research run that grows shared memory."""

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, status

from webwhen.access import ClerkUser, require_admin
from webwhen.core.config import settings
from webwhen.scheduler.research import run_research

router = APIRouter()


@router.post("/research/run", status_code=status.HTTP_202_ACCEPTED)
async def admin_run_research(
    background_tasks: BackgroundTasks,
    admin: ClerkUser = Depends(require_admin),
):
    """Start the research run now; it is the same job the nightly cron runs."""
    if settings.webwhen_shadow:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Research does not run in shadow mode",
        )
    background_tasks.add_task(run_research)
    return {"status": "started"}
