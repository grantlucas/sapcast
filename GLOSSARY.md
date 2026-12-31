# Sapcast

Sapcast advises when to tap sugar maples by reading the coming week's
freeze-thaw cycles against where a location sits in its tapping season.

## Language

### Weather

**Source**:
One named weather forecast feeding Sapcast, giving a daily high and low per
date (Pirate Weather, ECMWF, GEM, GFS).
_Avoid_: model, provider, API

**Ensemble**:
The per-date average of every Source's daily high and low.
_Avoid_: aggregate, blend

**Conditions**:
A date's plain-language weather summary and icon, shown alongside its
temperatures. Only some Sources provide them.
_Avoid_: summary (alone), description

### Forecast

**Forecast**:
Everything Sapcast tells a user about a location for the coming week: its
Days, the per-Source temperatures, the Best Window, the Recommendation and the
Season Info.
_Avoid_: result, response, report

**Day**:
One forecast date with its Ensemble temperatures, Conditions and Rating.
_Avoid_: forecast day, entry

**Rating**:
How good a Day's freeze-thaw cycle is for sap flow: excellent, good, fair or
poor.
_Avoid_: grade, quality

**Best Window**:
The longest run of consecutive Days rated good or better.
_Avoid_: tapping window, streak

**Recommendation**:
The single piece of advice a Forecast gives, such as tap now, wait for an
upcoming window, or the season is over.
_Avoid_: advice, verdict

### Season

**Season Info**:
The calendar for a latitude: when tapping opens, the date to tap by, when the
season ends, and the shoulder bands either side.
_Avoid_: season dates, calendar

**Season Phase**:
Where today falls in the Season Info: before the season, early shoulder, in
season, late shoulder, or after the season.
_Avoid_: stage, period

**Shoulder**:
A band just before the season opens or just after it ends, where a sustained
freeze-thaw run in the Forecast can override the calendar.
_Avoid_: margin, grace period

**Season Context**:
The Season Phase and Season Info for a location on a given day, used to adjust
the Recommendation.

**Taphole Life**:
How long a taphole keeps producing before it dries up, about four weeks on an
open spout.

### Demo

**Demo Scenario**:
A hand-picked week of synthetic temperatures that drives the real Forecast so
every Recommendation can be seen out of season.
_Avoid_: fixture, mock forecast
