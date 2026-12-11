"""Persistent meeting invitations and independent cleanup of closed generations."""
from alembic import op
import sqlalchemy as sa

revision = '20261211_0061'
down_revision = '20261102_0060'
branch_labels = depends_on = None


def upgrade():
    op.add_column('room_sessions', sa.Column('encrypted_invite', sa.LargeBinary()))
    op.add_column('room_sessions', sa.Column('legacy_invite_hash', sa.String(64)))
    op.create_unique_constraint('uq_room_legacy_invite', 'room_sessions', ['legacy_invite_hash'])
    for constraint in sa.inspect(op.get_bind()).get_unique_constraints('room_sessions'):
        if constraint['column_names'] == ['room_id']:
            op.drop_constraint(constraint['name'], 'room_sessions', type_='unique')
    op.create_index('uq_room_active_session', 'room_sessions', ['room_id'], unique=True,
                    postgresql_where=sa.text('ended_at IS NULL'))
    op.alter_column('room_sessions', 'invite_expires_at', nullable=True)
    op.alter_column('room_sessions', 'invite_limit', nullable=True)
    op.execute('UPDATE room_sessions SET invite_expires_at = NULL, invite_limit = NULL WHERE ended_at IS NULL')


def downgrade():
    duplicate = op.get_bind().execute(sa.text(
        'SELECT room_id FROM room_sessions GROUP BY room_id HAVING count(*) > 1 LIMIT 1')).first()
    if duplicate:
        raise RuntimeError('Finish cleanup of closed meeting generations before downgrading')
    op.execute("UPDATE room_sessions SET invite_expires_at = coalesce(invite_expires_at, now() + interval '7 days'), invite_limit = coalesce(invite_limit, invite_uses + 1000)")
    op.alter_column('room_sessions', 'invite_expires_at', nullable=False)
    op.alter_column('room_sessions', 'invite_limit', nullable=False)
    op.drop_index('uq_room_active_session', table_name='room_sessions')
    op.create_unique_constraint('room_sessions_room_id_key', 'room_sessions', ['room_id'])
    op.drop_constraint('uq_room_legacy_invite', 'room_sessions', type_='unique')
    op.drop_column('room_sessions', 'legacy_invite_hash')
    op.drop_column('room_sessions', 'encrypted_invite')
